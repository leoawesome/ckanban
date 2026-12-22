//! Read-only projection for huddles. Never install a gallery row, or use a
//! role's execution/access fields as a bot's.
use super::{
    Fail, Team,
    bots::{Role, Roster, Store},
    jsv::Obj,
    presets,
};
use serde_json::{Value, json};

pub struct Catalogue {
    pub bots: Roster,
    roles: Vec<Role>,
    originals: Vec<(String, String)>,
}

fn unavailable(e: std::io::Error) -> Fail {
    Fail::new(409, e.to_string())
}
impl Team {
    pub fn room_catalogue(&self, slug: &str) -> Result<Catalogue, Fail> {
        let store = Store::new(&self.dir.root);
        let bots = store.list(Some(slug)).map_err(unavailable)?;
        let mut roles = store.roles(slug).map_err(unavailable)?;
        roles.retain(|r| r.name != presets::MAIN_PRESET);
        let mut originals = vec![];
        // Resolve legacy AI aliases against the migration snapshot. Never bind
        // an archived name to a new bot that happens to use it.
        for provider in crate::provider::PROVIDER_IDS {
            if let Some(row) = store
                .owner(slug, None, "", Some(provider))
                .map_err(unavailable)?
                && let Some(id) = store.original_id(&row).map_err(unavailable)?
            {
                originals.push((row["name"].as_str().unwrap_or_default().to_owned(), id));
            }
        }
        Ok(Catalogue {
            bots,
            roles,
            originals,
        })
    }
}
impl Catalogue {
    pub fn view(&self) -> Value {
        let bots: Vec<_> = self
            .bots
            .bots
            .iter()
            .map(|b| json!({"botId":b.id,"name":b.profile.name,"label":b.profile.label}))
            .collect();
        let roles: Vec<_> = self
            .roles
            .iter()
            .map(|r| json!({"roleId":r.name,"label":r.label.as_ref().unwrap_or(&r.name)}))
            .collect();
        json!({"bots":bots,"roles":roles,"defaultBotId":self.default_id()})
    }
    fn default_id(&self) -> Option<&str> {
        self.bots
            .default
            .as_deref()
            .or_else(|| match self.bots.bots.as_slice() {
                [b] => Some(b.id.as_str()),
                _ => None,
            })
    }
    pub fn agents(&self) -> Vec<Obj> {
        self.bots
            .bots
            .iter()
            .map(|b| {
                let mut row = serde_json::to_value(&b.profile.agent).unwrap();
                row["name"] = json!(b.profile.name);
                row["botId"] = json!(b.id);
                row["providerPicked"] = json!(true);
                row.as_object().unwrap().clone()
            })
            .collect()
    }

    /// Shared by editor saves, cards and template previews. Only explicitly
    /// reusable fields survive. In particular a resolved role body stays local.
    pub fn reusable(&self, row: &Value) -> Result<Value, Fail> {
        let resolved = self.resolve(row)?;
        let mut out = json!({});
        for k in [
            "botId",
            "roleId",
            "handle",
            "role",
            "mode",
            "workspace",
            "count",
            "lead",
            "canEdit",
            "host",
        ] {
            if let Some(v) = resolved.get(k) {
                out[k] = v.clone();
            }
        }
        if resolved.get("roleId").is_none() {
            if let Some(v) = row.get("prompt") {
                out["prompt"] = v.clone();
            }
        }
        Ok(out)
    }

    // Convert historical rows at read time. An explicit missing ID never follows
    // a recycled name. Preserve the original job even when its bot was swapped.
    pub fn resolve(&self, row: &Value) -> Result<Value, Fail> {
        let get = |k: &str| {
            row.get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        let original = |name: &str| {
            self.originals
                .iter()
                .find(|(n, _)| n == name)
                .map(|(_, id)| id.as_str())
        };
        let old = get("preset");
        let missing = || Fail::new(409, "Choose an available teammate for this seat");
        let id = if let Some(id) = get("botId") {
            id
        } else if let Some(pin) = get("teammate") {
            original(pin).ok_or_else(missing)?
        } else {
            old.and_then(original)
                .or_else(|| self.default_id())
                .ok_or_else(missing)?
        };
        let bot = self.bots.select(id).map_err(unavailable)?;
        let mut out = row.clone();
        out.as_object_mut()
            .ok_or_else(missing)?
            .shift_remove("allocated");
        let name = &bot.profile.name;
        out["botId"] = json!(id);
        out["preset"] = json!(name);
        out["handle"] = json!(
            get("handle")
                .or(old)
                .or_else(|| get("role").filter(|_| get("botId").is_none()))
                .unwrap_or(name)
        );
        // Keep historical routing modes. No catalogue field confers rights.
        if let Some(n) = old
            && get("mode").is_none()
            && let Some(mode) = presets::builtins()
                .iter()
                .find(|p| p["name"] == n)
                .and_then(|p| p.get("mode"))
        {
            out["mode"] = mode.clone();
        }
        let role = get("roleId").or_else(|| old.filter(|n| original(n).is_none()));
        if let Some(key) = role {
            let r = self.roles.iter().find(|r| r.name == key).ok_or_else(|| {
                Fail::new(
                    if old.is_some() { 400 } else { 409 },
                    format!("Role {key} is unavailable"),
                )
            })?;
            if get("prompt").is_none() {
                out["roleId"] = json!(key);
                out["prompt"] = json!(r.prompt);
            }
            out["role"] = json!(get("role").or(r.label.as_deref()).unwrap_or(key));
        } else {
            out["role"] = json!(get("role").unwrap_or(name));
        }
        Ok(out)
    }
}
