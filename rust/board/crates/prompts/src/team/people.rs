//! `GET /api/profiles/:slug/teammates`: the one list of teammates, with the default one, what each runs on and whether
//! it can work now; and `POST .../teammates/default`. `jobs` and `counts` are empty here (filled by the part that
//! knows the jobs and the running work).

use serde_json::{Map, Value, json};

use super::ai::{self, Work};
use super::ai_rows::runs_on;
use super::first::needs_first;
use super::gallery;
use super::jsv::Obj;
use super::presets;
use super::store::{Fail, Team};
use super::who::Who;
use crate::provider::choice::{self, AiInfo};
use crate::provider::{CLAUDE, provider_name};

fn text<'a>(p: &'a Obj, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// What a teammate says it does in lists: its own line, else its gallery entry's, else its prompt's first sentence.
pub fn does(p: &Obj) -> String {
    if let Some(d) = text(p, "does") {
        return d.to_string();
    }
    let prompt = text(p, "prompt").unwrap_or("");
    let entry = gallery::made_from(p).and_then(gallery::entry).filter(|e| text(e, "prompt") == Some(prompt));
    entry.map(gallery::line).unwrap_or_else(|| presets::first_sentence(prompt))
}

/// The plain name on the nameplate: the saved one, else the handle as words ("QA lead").
pub fn label(p: &Obj) -> String {
    text(p, "label").map(str::to_string).unwrap_or_else(|| presets::label_of(text(p, "name").unwrap_or("")))
}

/// A teammate's saved face (`avatars.json`, by handle; an AI's own also under the AI's id): `{ animal, tile }`, null
/// when the user picked none (the page shows its default look).
fn face(p: &Obj, faces: &Map<String, Value>) -> Value {
    let of = |k: &str| faces.get(k).and_then(Value::as_object).filter(|l| l.contains_key("animal") || l.contains_key("tile"));
    let own = text(p, "name").and_then(of).or_else(|| presets::ai_of(p).and_then(of));
    own.map(|l| json!({ "animal": l.get("animal"), "tile": l.get("tile") })).unwrap_or(Value::Null)
}

/// A teammate on what it did (an alert, a lesson): `{ name, label, face }`.
pub fn card(p: &Obj, faces: &Map<String, Value>) -> Value {
    json!({ "name": text(p, "name"), "label": label(p), "face": face(p, faces) })
}

/// Every saved face (`avatars.json`).
pub fn faces(root: &std::path::Path) -> Map<String, Value> {
    let v = std::fs::read_to_string(root.join("avatars.json")).ok().and_then(|t| ckanban_core::datafile::parse_json(&t));
    v.and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

/// What a teammate or a ticket runs on, as every list shows it (`runsOn`).
pub fn runs_on_json(ais: &[AiInfo], ai: &str, model: Option<&str>, effort: Option<&str>) -> Value {
    json!({ "ai": ai, "aiName": provider_name(ai), "model": model, "effort": effort, "modelLabel": ai::ai_label(ais, ai, model) })
}

fn one(p: &Obj, ais: &[AiInfo], faces: &Map<String, Value>, work: &Work, default: Option<&str>) -> Value {
    let name = text(p, "name").unwrap_or("");
    let ai = text(p, "provider").and_then(choice::ai_id).unwrap_or(CLAUDE);
    json!({
        "name": name,
        "label": label(p),
        "does": does(p),
        "face": face(p, faces),
        "runsOn": runs_on_json(ais, ai, text(p, "model"), text(p, "effort")),
        "aiOf": presets::ai_of(p),
        "scope": text(p, "source"),
        "version": text(p, "updatedAt"),
        "editTarget": text(p, "editTarget"),
        "shared": text(p, "source") == Some("global") || text(p, "base") == Some("global"),
        "gallery": text(p, "gallery"),
        "isDefault": default == Some(name),
        "canWork": work.can,
        "restsTill": work.rests_till,
        "why": work.why,
        // What the Team page's editor needs for any teammate, an AI's own too (GET /huddle-presets leaves those out).
        "prompt": text(p, "prompt").unwrap_or(""),
        "mode": text(p, "mode").unwrap_or("tagged"),
        "lead": p.get("lead").and_then(Value::as_bool).unwrap_or(false),
        "canEdit": p.get("canEdit").and_then(Value::as_bool).unwrap_or(false),
        "workspace": text(p, "workspace").unwrap_or("shared"),
        "jobs": [],
        "counts": { "desks": 0, "visiting": 0, "meetings": 0, "tasks": 0, "needsYou": 0 },
    })
}

/// `needs_first` with personal teammates: nobody was ever made, hidden ones count.
fn personal_needs_first(who: &Who) -> bool {
    who.core_revision == 1 && who.rows.is_empty() && !who.archive.iter().any(|r| r.contains_key("botId"))
}

impl Team {
    /// Whether any board works on Claude (`uses_claude`). Blocking: a few small files per board.
    pub fn claude_in_use(&self) -> bool {
        self.boards().iter().any(|b| self.uses_claude(b))
    }

    /// Whether board `slug` works on Claude: a teammate runs on it, or the board has no default one and follows its
    /// settings. The page's sign-in strip asks the same (`App.tsx`, `ClaudeSignInStrip`), but only of the teammates it
    /// lists; here a hidden one counts too, as its schedules and jobs go on. A list that can't be read counts as Claude.
    /// Blocking, as `ais`.
    pub fn uses_claude(&self, slug: &str) -> bool {
        let who = self.who(slug);
        if who.bot_error.is_some() {
            return true;
        }
        let ais = self.ais();
        let no_default = who.starter().is_none() && (who.personal || who.default().is_none());
        let hidden = who.archive.iter().filter(|r| r.contains_key("botId"));
        who.rows.iter().chain(hidden).any(|r| super::jobs::ai_of_row(&runs_on(r, &ais)) == CLAUDE)
            || (no_default && !(if who.personal { personal_needs_first(&who) } else { needs_first(&who) }) && self.profile_map(slug).and_then(|p| text(&p, "provider").and_then(choice::ai_id)).unwrap_or(CLAUDE) == CLAUDE)
    }

    /// The list: the default teammate first, then by name. Empty (`default` null) before the first teammate exists.
    /// Blocking: a few small files.
    pub fn people(&self, slug: &str) -> Result<Value, Fail> {
        if !self.has_board_or_none(slug) {
            return Err(Fail::new(404, format!("board {slug} not found")));
        }
        let (who, global) = {
            let _w = super::store::WRITES.lock();
            (self.who(slug), self.level_presets(None))
        };
        if let Some(e) = &who.bot_error {
            return Err(Fail::new(409, e.clone()));
        }
        let default = if who.personal {
            who.starter().map(str::to_owned)
        } else {
            who.starter().or_else(|| who.default().and_then(|p| text(p, "name"))).map(str::to_string)
        };
        if !who.personal && who.rows.is_empty() {
            return Ok(json!({ "default": null, "needsFirst": needs_first(&who), "teammates": [] }));
        }
        let ais = self.ais();
        let faces = faces(&self.dir.root);
        let mut rows: Vec<Obj> = who.rows.iter().map(|p| {
            let mut row = runs_on(p, &ais);
            row.insert("editTarget".into(), Self::edit_target(slug, p, &global).into());
            row
        }).collect();
        rows.sort_by_key(|p| (text(p, "name") != default.as_deref(), text(p,"handle").or_else(||text(p, "name")).unwrap_or("").to_string()));
        let list: Vec<Value> = rows
            .iter()
            .map(|p| {
                let name = text(p, "name").unwrap_or("");
                let mut out = one(p, &ais, &faces, &self.work_of(p), default.as_deref());
                if who.personal {
                    out["botId"] = name.into();
                    out["origin"] = p["origin"].clone();
                    out["handle"] = p["handle"].clone();
                    // Null also when that board was deleted a moment ago.
                    out["homeBoard"] = text(p, "homeBoard").and_then(|h| self.profile_map(h).map(|b| json!({ "slug": h, "name": text(&b, "name").unwrap_or(h) }))).into();
                    out["eligibleDefault"] = json!(out["canWork"] == true || !out["restsTill"].is_null());
                }
                out
            })
            .collect();
        if who.personal {
            let gone = who.gone.iter().map(|r| json!({"name":r["name"],"handle":r["handle"],"label":label(r),"hidden":false,"deleted":true,"botId":null,"origin":r["origin"],"now":null}));
            let legacy: Vec<_> = who.archive.iter().map(|r| json!({"name":r.get("name"),"handle":r.get("handle"),"label":label(r),"hidden":r.contains_key("botId"),"deleted":who.gone_owner(r).is_some(),"botId":r.get("botId"),"origin":r.get("origin"),
                // Who a setting saved under this name means now ("Who does tasks").
                "now":r.get("name").and_then(Value::as_str).and_then(|n| who.saved_choice(n)).map(|m| m["name"].clone())})).chain(gone).collect();
            let why = match default.as_deref().and_then(|n| list.iter().find(|r| r["botId"] == n)) {
                Some(r) if r["eligibleDefault"] == true => Value::Null,
                Some(r) => r["why"].clone(),
                None if who.core_revision > 1 || !list.is_empty() => json!("Choose an available teammate in Team"),
                _ => Value::Null,
            };
            return Ok(
                json!({"defaultProblem":why,"default":default,"coreAgent":who.core_agent,"boardOverride":who.board_override,"coreRevision":who.core_revision,"needsFirst":personal_needs_first(&who),"teammates":list,"legacyOwners":legacy}),
            );
        }
        Ok(json!({ "default": default, "needsFirst": who.starter().is_none() && needs_first(&who), "teammates": list,
            "coreAgent": who.core_agent, "coreRevision": who.core_revision, "boardOverride": who.board_override }))
    }

    /// Whether this teammate can work now, from the board's kept answer (`AiSource::work`).
    pub fn work_of(&self, p: &Obj) -> Work {
        let ai = text(p, "provider").and_then(choice::ai_id).unwrap_or(CLAUDE);
        self.work(ai)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_teammates_plain_name_has_the_right_capitals_and_a_typed_one_stays() {
        let of = |v: Value| label(v.as_object().unwrap());
        for (handle, want) in [("qa", "QA"), ("qa-lead", "QA lead"), ("ux-critic", "UX critic"), ("senior-qa", "Senior QA"), ("quality", "Quality"), ("blast-radius", "Blast radius")] {
            assert_eq!(of(json!({ "name": handle })), want);
        }
        assert_eq!(of(json!({ "name": "qa", "label": "Qa pal" })), "Qa pal");
    }
}
