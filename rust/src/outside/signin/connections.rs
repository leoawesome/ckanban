//! `/api/connections*`: the passes file seen as one connection list for every AI and the automations (contracts/api.md,
//! "Connections"). Same Store and lock as `/api/passes*`, which stays for the Keys tab and older callers; keys for
//! scripts (`envName`) never show here. Every change is the user's only (a run can't turn on its own access) and tells
//! the window through `integration.updated` (the Store's notify).
//!
//! `GET` stays cheap: the passes file, the automations' small files (as `GET /api/passes`), the boards' names, and
//! Claude's servers and the AIs from what the board already keeps in memory (no `claude mcp list`, no probing).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::shape::{self, AIS, Boards};
use super::{Fault, SignIn, field, gone, http_url, name_or, now_ms, oauth, one_line, text_of};
use crate::js;
use crate::mask;
use crate::outside::{Answer, Call};
use crate::passes::{self as front, PASSES_FILE};

/// Hosts whose servers let in only apps an admin approved: they stay Claude only.
const UNSHAREABLE: [(&str, &str); 1] = [("mcp.slack.com", "Slack only lets in apps your workspace admin approves, so it stays Claude only.")];
/// Hosts a Share try found can't register the board by itself (`no_registration`), added as they are found.
pub const UNSHAREABLE_FILE: &str = "connections-unshareable.json";

impl SignIn {
    /// Every `/api/connections...` route.
    pub(super) async fn connections_route(self: &Arc<Self>, c: &Call<'_>) -> Result<Answer, Answer> {
        let (parts, m) = (c.parts, c.method);
        let p = |i: usize| parts.get(i).map(String::as_str);
        if parts.len() == 1 && m == "GET" {
            let me = self.clone();
            let board = url::form_urlencoded::parse(c.query.as_bytes()).find(|(k, _)| k == "board").map(|(_, v)| v.into_owned());
            return Ok(match tokio::task::spawn_blocking(move || me.list_view(board.as_deref())).await.ok().flatten() {
                Some(v) => Answer::Json(200, v),
                None => Answer::error(500, format!("{PASSES_FILE} can't be read")),
            });
        }
        let id = p(1).unwrap_or("").to_string();
        if parts.len() == 3 && p(2) == Some("tools") && m == "GET" {
            self.connection(&id).await.map_err(|f| f.answer())?;
            return self.tools_route(c, &id).await;
        }
        // Every change is the user's: a run (or any program on this Mac) can't turn on its own access.
        (c.user)("Changing a connection")?;
        let body = || -> Result<Value, Answer> {
            let b = super::super::body_json(c.body)?;
            Ok(if b.is_null() { json!({}) } else { b })
        };
        if parts.len() == 1 && m == "POST" {
            let b = body()?;
            let p = self.add_connection(&b).await.map_err(|f| f.answer())?;
            return Ok(Answer::Json(201, self.connection_view(&p).await));
        }
        if parts.len() == 2 && m == "PATCH" {
            let b = body()?;
            let p = self.change_connection(&id, &b).await.map_err(|f| f.answer())?;
            return Ok(Answer::Json(200, self.connection_view(&p).await));
        }
        if parts.len() == 2 && m == "DELETE" {
            let force = url::form_urlencoded::parse(c.query.as_bytes()).any(|(k, v)| k == "force" && (v == "1" || v == "true"));
            self.delete_connection(&id, force).await.map_err(|f| f.answer())?;
            return Ok(Answer::Empty(204));
        }
        if parts.len() == 3 && p(2) == Some("sign-in") && m == "POST" {
            self.connection(&id).await.map_err(|f| f.answer())?;
            return match self.authorize(&id).await {
                Ok(url) => Ok(Answer::Json(200, json!({ "url": url }))),
                Err(f) => {
                    if matches!(&f, Fault::Pass { code: Some("no_registration"), .. }) {
                        self.note_unshareable(&id).await;
                    }
                    Err(f.answer())
                }
            };
        }
        if parts.len() == 3 && p(2) == Some("sign-out") && m == "POST" {
            let p = self.sign_out(&id).await.map_err(|f| f.answer())?;
            return Ok(Answer::Json(200, self.connection_view(&p).await));
        }
        Err(Answer::error(404, "not found"))
    }

    /// `GET /api/connections/:id/tools` and `GET /api/passes/:id/tools`. The user, or a run with a live claim that was
    /// offered this connection (`?claim=`) while it is on for that run's AI and board, gets the service's list (it may
    /// use and renew the saved sign-in). Anyone else (a run's `ckanban` tools, any program on this Mac) gets only the
    /// list kept from before, without touching the sign-in.
    pub(super) async fn tools_route(self: &Arc<Self>, c: &Call<'_>, id: &str) -> Result<Answer, Answer> {
        let live = (c.user)("Loading a connection's tools").is_ok() || self.claim_allows(c, id).await;
        if !live {
            // The same answers as a load for an unknown pass or a key for scripts (no service to call).
            let Some(p) = self.get(id).await else { return Err(gone().answer()) };
            if !shape::is_connection(&p) {
                return Err(Fault::pass(400, format!("{} is a key for scripts ({}), not a service the board can call", field(&p, "name"), field(&p, "envName"))).answer());
            }
            let kept = self.tool_cache.lock().get(id).map(|(_, l)| l.clone());
            return match kept {
                Some(list) => Ok(Answer::Json(200, Value::Array(super::tool_summaries(list)))),
                None => {
                    let name = field(&p, "name");
                    Err(Answer::Json(
                        409,
                        json!({ "error": format!("{name}'s tools aren't loaded yet. Ask the user to open {name} in Connections (that loads them), then try again."), "code": "not_loaded" }),
                    ))
                }
            };
        }
        match self.tools(id).await {
            Ok(v) => Ok(Answer::Json(200, Value::Array(v))),
            Err(f @ Fault::Pass { .. }) => Err(f.answer()),
            Err(f) => Err(Answer::error(502, self.mask(f.message()).await)),
        }
    }

    /// A `?claim=` on this Mac's listener: live, offered `id`, and the connection on for its AI and board now.
    async fn claim_allows(&self, c: &Call<'_>, id: &str) -> bool {
        if !c.local {
            return false;
        }
        let Some(secret) = url::form_urlencoded::parse(c.query.as_bytes()).find(|(k, _)| k == "claim").map(|(_, v)| v.into_owned()) else { return false };
        let Some(claim) = self.claims.get().and_then(|cl| cl.check(&secret)) else { return false };
        if !claim.ids.iter().any(|i| i == id) {
            return false;
        }
        self.get(id).await.is_some_and(|p| shape::is_connection(&p) && shape::ai_on(&p, &claim.ai) && shape::on_board(&p, &claim.board))
    }

    /// A pass that is a connection (a key for scripts is not one: 404).
    async fn connection(&self, id: &str) -> Result<Map<String, Value>, Fault> {
        self.get(id).await.filter(shape::is_connection).ok_or_else(gone)
    }

    // ----- the list -----

    /// `GET /api/connections`. None: the passes file can't be read. Blocking.
    fn list_view(&self, board: Option<&str>) -> Option<Value> {
        let all = self.store.read();
        let used = self.front.used()?;
        let dir = ckanban_core::DataDir::new(self.root.clone());
        let mut access = None;
        let mut own = std::collections::HashSet::new();
        let boards: Vec<(String, String)> = dir
            .list_profiles()
            .ok()?
            .iter()
            .filter_map(|p| {
                let slug = p.slug()?.to_string();
                if p.of_teammate().is_some() {
                    own.insert(slug.clone());
                }
                if board == Some(&slug) {
                    access = Some(ckanban_board::runs::connectors::board_connector_options(p.record.get("claudeAiConnectors")));
                }
                let name = p.name().as_str().map(str::to_string).filter(|n| !n.is_empty()).unwrap_or_else(|| slug.clone());
                Some((slug, name))
            })
            .collect();
        let claude = self.claude_servers();
        let secrets = mask::pass_secrets(&all);
        let unshareable = read_unshareable(&self.root);
        let connections: Vec<Value> =
            all.iter().filter_map(Value::as_object).filter(|p| shape::is_connection(p)).map(|p| view(p, &all, &secrets, &used, &boards, &claude)).collect();
        let claude_own: Vec<Value> = claude.iter().filter_map(Value::as_object).map(|s| claude_view(s, &all, &unshareable)).collect();
        let ais: Vec<Value> = {
            let known = self.ai_list.get().map(|f| f()).unwrap_or_default();
            AIS.iter()
                .map(|a| {
                    let k = known.iter().find(|x| x.get("id").and_then(Value::as_str) == Some(a));
                    let name = k.and_then(|x| x.get("name")).and_then(Value::as_str).unwrap_or(shape::ai_name(a));
                    let installed = k.and_then(|x| x.get("installed")).and_then(Value::as_bool).unwrap_or(*a == "claude");
                    json!({ "id": a, "name": name, "installed": installed })
                })
                .collect()
        };
        // The boards to pick from: a teammate's own one is named where it is used, and never offered.
        let boards: Vec<Value> = boards.into_iter().filter(|b| !own.contains(&b.0)).map(|(slug, name)| json!({ "slug": slug, "name": name })).collect();
        let mut result = json!({ "connections": connections, "claude": claude_own, "boards": boards, "ais": ais });
        if let (Some(slug), Some(options)) = (board, access) {
            let (_, hidden) = super::runs::pick(&all, slug, "claude", &claude);
            result["teammateAccess"] = teammate_access(&claude, options, &hidden);
        }
        Some(result)
    }

    /// One connection as the window sees it (after a change).
    async fn connection_view(self: &Arc<Self>, p: &Map<String, Value>) -> Value {
        let me = self.clone();
        let p = p.clone();
        tokio::task::spawn_blocking(move || {
            let all = me.store.read();
            let used = me.front.used().unwrap_or_default();
            let dir = ckanban_core::DataDir::new(me.root.clone());
            let boards: Vec<(String, String)> = shape::boards_of(&p)
                .to_json()
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(|s| (s.to_string(), dir.profile(s).and_then(|pr| pr.name().as_str().map(str::to_string)).unwrap_or_else(|| s.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            view(&p, &all, &mask::pass_secrets(&all), &used, &boards, &me.claude_servers())
        })
        .await
        .unwrap_or(Value::Null)
    }

    // ----- changes -----

    /// `POST /api/connections`: a sign-in (`{url, name?}`), a key for a server (`{url, secret, name?}`), Share with
    /// every AI (`{fromClaude}`), or a program from Claude's settings (`{claudeName}`). New ones are on for every AI,
    /// the automations and every board unless the body says otherwise.
    async fn add_connection(&self, b: &Value) -> Result<Map<String, Value>, Fault> {
        let o = b.as_object().cloned().unwrap_or_default();
        let ais = parse_ais(o.get("ais"), [true; 4])?;
        let automations = match o.get("automations") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(x)) => *x,
            Some(_) => return Err(Fault::pass(400, "automations must be true or false")),
        };
        let boards = self.parse_boards(o.get("boards"))?.unwrap_or(Boards::All);
        let text = |k: &str| o.get(k).and_then(Value::as_str).map(|s| js::trim(s).to_string()).filter(|s| !s.is_empty());
        let mut p = Map::new();
        p.insert("id".into(), json!(front::new_id()));
        let mut claude_name: Option<String> = None;
        let (kind, url, name, from_claude) = if let Some(from) = text("fromClaude") {
            // Only Claude Code servers can be shared.
            let servers = self.claude_servers();
            let Some(sv) = servers.iter().find(|s| s.get("name").and_then(Value::as_str) == Some(from.as_str())) else {
                return Err(Fault::pass(404, format!("{from} isn't in Claude's list any more")));
            };
            if sv["scope"] == "claude.ai" {
                return Err(Fault::Pass { status: 409, msg: "Managed outside the board.".into(), code: Some("no_registration") });
            }
            let target = sv.get("target").and_then(Value::as_str).unwrap_or("");
            let transport = sv.get("transport").and_then(Value::as_str).unwrap_or("");
            if transport == "stdio" {
                claude_name = Some(from.clone());
                ("local", None, ckanban_board::runs::connectors::short_connector_name(&from), Some(from))
            } else {
                let url = http_url(Some(&json!(target)))?;
                if let Some(why) = blocked(&url, &read_unshareable(&self.root)) {
                    return Err(Fault::Pass { status: 409, msg: why, code: Some("no_registration") });
                }
                ("mcp", Some(url), ckanban_board::runs::connectors::short_connector_name(&from), Some(from))
            }
        } else if let Some(cn) = text("claudeName") {
            self.local_server(&cn)?;
            claude_name = Some(cn.clone());
            ("local", None, cn, None)
        } else {
            let url = http_url(o.get("url"))?;
            if let Some(why) = blocked(&url, &read_unshareable(&self.root)) {
                return Err(Fault::Pass { status: 409, msg: why, code: Some("no_registration") });
            }
            let host = url::Url::parse(&url).map(|u| oauth::host_of(&u)).unwrap_or_default();
            if o.contains_key("secret") { ("key", Some(url), host, None) } else { ("mcp", Some(url), host, None) }
        };
        let name = name_or(o.get("name"), &name);
        p.insert("kind".into(), json!(kind));
        p.insert("name".into(), json!(name));
        p.insert("claudeName".into(), claude_name.clone().map(Value::String).unwrap_or(Value::Null));
        if let Some(u) = &url {
            p.insert("url".into(), json!(u));
        }
        if kind == "key" {
            let secret = text("secret").unwrap_or_default();
            if secret.is_empty() {
                return Err(Fault::pass(400, "Paste the key"));
            }
            if !one_line(&secret) {
                return Err(Fault::pass(400, "The key must be on one line"));
            }
            p.insert("secret".into(), json!(secret));
        }
        p.insert("status".into(), json!(if kind == "mcp" { "pending" } else { "connected" }));
        p.insert("error".into(), Value::Null);
        p.insert("ais".into(), shape::ais_json(ais));
        p.insert("automations".into(), json!(automations));
        p.insert("boards".into(), boards.to_json());
        if let Some(f) = from_claude {
            p.insert("fromClaude".into(), json!(f));
        }
        p.insert("createdAt".into(), json!(ckanban_core::time::iso(now_ms())));
        let base = shape::slugify(&name);
        self.blocking(move |s| {
            // The slug is picked against the file as it is, and checked again under the lock.
            p.insert("slug".into(), json!(shape::unique_slug(&base, &s.read(), None)));
            let check = |all: &[Value]| -> Result<(), Fault> { add_clash(&p, all) };
            s.save(p.clone(), Some(&check)).map(|_| p)
        })
        .await
    }

    /// `PATCH /api/connections/:id`: its name, AIs, automations switch and boards.
    async fn change_connection(&self, id: &str, b: &Value) -> Result<Map<String, Value>, Fault> {
        let o = b.as_object().cloned().unwrap_or_default();
        let name = match o.get("name") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !js::trim(s).is_empty() => Some(name_or(Some(&json!(s)), "")),
            Some(_) => return Err(Fault::pass(400, "Give the connection a name")),
        };
        let automations = match o.get("automations") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(x)) => Some(*x),
            Some(_) => return Err(Fault::pass(400, "automations must be true or false")),
        };
        let boards = self.parse_boards(o.get("boards"))?;
        let ais = o.get("ais").filter(|v| !v.is_null()).cloned();
        if let Some(a) = &ais {
            parse_ais(Some(a), [false; 4])?;
        }
        let id = id.to_string();
        self.blocking(move |s| {
            let _lock = front::FileLock::take(&s.file).map_err(|e| Fault::Other(format!("can't lock {PASSES_FILE}: {e}")))?;
            let mut all = s.read();
            let Some(i) = all.iter().position(|x| x.get("id").and_then(Value::as_str) == Some(id.as_str()) && x.as_object().is_some_and(shape::is_connection)) else {
                return Err(gone());
            };
            // Unique in the file (two old entries with one name, or a stored slug another entry has).
            let slug = shape::slug_in(all[i].as_object().expect("a connection is an object"), &all);
            let p = all[i].as_object_mut().expect("a connection is an object");
            if p.get("slug").and_then(Value::as_str) != Some(slug.as_str()) {
                // Fixed from now on (before a rename), so renaming never changes a run's tool names.
                p.insert("slug".into(), json!(slug));
            }
            if let Some(n) = name {
                p.insert("name".into(), json!(n));
            }
            if let Some(a) = &ais {
                let now = parse_ais(Some(a), shape::ais_of(p))?;
                p.insert("ais".into(), shape::ais_json(now));
            } else if !p.contains_key("ais") {
                // Written once, so the defaults an old entry reads with stay what the user saw.
                p.insert("ais".into(), shape::ais_json(shape::ais_of(p)));
            }
            if let Some(x) = automations {
                p.insert("automations".into(), json!(x));
            }
            if let Some(bs) = &boards {
                p.insert("boards".into(), bs.to_json());
            }
            p.insert("savedAt".into(), json!(ckanban_core::time::iso(now_ms())));
            let out = p.clone();
            front::write_passes(&s.file, &all).map_err(|e| Fault::Other(e.to_string()))?;
            drop(_lock);
            (s.notify)(PASSES_FILE);
            Ok(out)
        })
        .await
    }

    /// `POST /api/connections/:id/sign-out`: its tokens go, its switches stay.
    async fn sign_out(&self, id: &str) -> Result<Map<String, Value>, Fault> {
        // Only its own fields, on the entry as it is in the file under the lock: a switch changed meanwhile stays.
        let pid = id.to_string();
        let p = self
            .blocking(move |s| {
                s.update(&pid, |p| {
                    if !shape::is_connection(p) {
                        return Err(gone());
                    }
                    if text_of(p.get("kind")) != Some("mcp") {
                        return Err(Fault::pass(400, "This connection has no sign-in step"));
                    }
                    p.remove("tokens");
                    p.insert("status".into(), json!("pending"));
                    p.insert("error".into(), Value::Null);
                    p.insert("signedInAt".into(), Value::Null);
                    p.insert("savedAt".into(), json!(ckanban_core::time::iso(now_ms())));
                    Ok(true)
                })
            })
            .await?
            .ok_or_else(gone)?;
        self.forget_sessions(id);
        self.tool_cache.lock().remove(id);
        Ok(p)
    }

    /// `DELETE /api/connections/:id`: refused while automations use it, unless forced.
    async fn delete_connection(&self, id: &str, force: bool) -> Result<(), Fault> {
        self.connection(id).await?;
        if !force {
            let fr = self.front.clone();
            let used = tokio::task::spawn_blocking(move || fr.used()).await.ok().flatten().unwrap_or_default();
            if let Some((_, n, names)) = used.iter().find(|u| u.0 == id).filter(|u| u.1 > 0) {
                let list: Vec<String> = names.iter().map(js::string).collect();
                return Err(Fault::Pass {
                    status: 409,
                    msg: format!("{n} automation{} use{} it: {}. Remove {} first, or delete anyway.", if *n == 1 { "" } else { "s" }, if *n == 1 { "s" } else { "" }, list.join(", "), if *n == 1 { "it" } else { "them" }),
                    code: Some("in_use"),
                });
            }
        }
        let pid = id.to_string();
        self.blocking(move |s| s.remove(&pid)).await?;
        self.forget_sessions(id);
        self.tool_cache.lock().remove(id);
        Ok(())
    }

    /// `"all"`, a list of existing board slugs, or missing (None).
    fn parse_boards(&self, v: Option<&Value>) -> Result<Option<Boards>, Fault> {
        match v {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if s == "all" => Ok(Some(Boards::All)),
            Some(Value::Array(a)) => {
                let mut out: Vec<String> = Vec::new();
                for x in a {
                    let Some(slug) = x.as_str().filter(|s| self.board_exists(s)) else {
                        return Err(Fault::pass(400, format!("There is no board \"{}\"", js::string(x))));
                    };
                    if !out.iter().any(|o| o == slug) {
                        out.push(slug.to_string());
                    }
                }
                Ok(Some(Boards::Some(out)))
            }
            Some(_) => Err(Fault::pass(400, "boards must be \"all\" or a list of boards")),
        }
    }

    /// A Share or sign-in found the service can't register the board by itself: its host stops being offered.
    async fn note_unshareable(&self, id: &str) {
        let Some(url) = self.get(id).await.and_then(|p| p.get("url").and_then(Value::as_str).map(str::to_string)) else { return };
        let Some(host) = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_string)) else { return };
        let root = self.root.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let mut hosts = read_unshareable(&root);
            if !hosts.contains(&host) {
                hosts.push(host);
                let _ = ckanban_core::datafile::write_json(&root.join(UNSHAREABLE_FILE), &json!({ "hosts": hosts }), ckanban_core::datafile::formats::PROFILE);
            }
        })
        .await;
    }
}

/// Why a new connection can't be saved next to the ones in `all` (under the lock): the same account again (same
/// address and name), the same program, or a slug another add took meanwhile.
fn add_clash(p: &Map<String, Value>, all: &[Value]) -> Result<(), Fault> {
    let conns = || all.iter().filter_map(Value::as_object).filter(|x| shape::is_connection(x));
    if let Some(u) = text_of(p.get("url")) {
        let low = |x: &Map<String, Value>| text_of(x.get("name")).map(str::to_lowercase);
        if let Some(x) = conns().find(|x| text_of(x.get("url")).is_some_and(|xu| shape::same_address(xu, u)) && low(x) == low(p)) {
            let n = field(x, "name");
            return Err(Fault::pass(409, format!("{n} is already in the list. Sign in again there, or give this one another name (like \"{n} (work)\").")));
        }
    }
    if text_of(p.get("kind")) == Some("local")
        && let Some(cn) = text_of(p.get("claudeName"))
        && let Some(x) = conns().find(|x| text_of(x.get("kind")) == Some("local") && text_of(x.get("claudeName")) == Some(cn))
    {
        return Err(Fault::pass(409, format!("{cn} is already in the list as {}", field(x, "name"))));
    }
    let slug = shape::slug_of(p);
    if conns().any(|x| shape::slug_of(x) == slug) {
        return Err(Fault::pass(409, "Another connection was just added with that name: try again"));
    }
    Ok(())
}

/// `ais` from a body over `base`: an object of known AI ids to true or false.
fn parse_ais(v: Option<&Value>, base: [bool; 4]) -> Result<[bool; 4], Fault> {
    let mut out = base;
    match v {
        None | Some(Value::Null) => Ok(out),
        Some(Value::Object(m)) => {
            for (k, x) in m {
                let Some(i) = AIS.iter().position(|a| a == k) else {
                    return Err(Fault::pass(400, format!("There is no AI \"{k}\": use claude, codex, gemini or grok")));
                };
                let Some(on) = x.as_bool() else { return Err(Fault::pass(400, format!("ais.{k} must be true or false"))) };
                out[i] = on;
            }
            Ok(out)
        }
        Some(_) => Err(Fault::pass(400, "ais must be an object like {\"codex\": true}")),
    }
}

/// The hosts found unshareable (small file; missing: none).
pub fn read_unshareable(root: &std::path::Path) -> Vec<String> {
    std::fs::read(root.join(UNSHAREABLE_FILE))
        .ok()
        .and_then(|t| serde_json::from_slice::<Value>(&t).ok())
        .and_then(|v| v.get("hosts").and_then(Value::as_array).cloned())
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

/// Why this address can't be a connection (it stays Claude only), if it can't.
fn blocked(url: &str, found: &[String]) -> Option<String> {
    let host = url::Url::parse(url).ok()?.host_str()?.to_string();
    if let Some((_, why)) = UNSHAREABLE.iter().find(|(h, _)| *h == host) {
        return Some((*why).to_string());
    }
    found.iter().any(|h| *h == host).then(|| format!("{host} can't let the board sign in by itself, so it stays Claude only."))
}

/// Use the same exclusions as a new Claude run, including board services replacing account tools.
fn teammate_access(servers: &[Value], options: ckanban_board::runs::connectors::ConnectorRunOptions, hidden: &[String]) -> Value {
    use ckanban_board::runs::connectors::{connector_tool_prefix, short_connector_name};
    let mut rows = Vec::new();
    for server in servers.iter().filter(|s| s["scope"] == "claude.ai" && s["status"] == "connected") {
        let Some(name) = server["name"].as_str() else { continue };
        let prefix = connector_tool_prefix(name);
        let short = short_connector_name(name);
        if options.env.is_empty() && options.selected.as_ref().is_none_or(|names| names.contains(&short)) && !hidden.contains(&prefix) {
            rows.push(short);
        }
    }
    json!(rows)
}

/// The claude.ai connector a connection replaces in Claude runs (same address), when it is on for Claude.
fn twin_of(p: &Map<String, Value>, claude: &[Value]) -> Option<String> {
    let url = p.get("url").and_then(Value::as_str)?;
    claude
        .iter()
        .filter(|s| s.get("scope").and_then(Value::as_str) == Some("claude.ai"))
        .find(|s| s.get("target").and_then(Value::as_str).is_some_and(|t| shape::same_address(t, url)))
        .and_then(|s| s.get("name").and_then(Value::as_str).map(str::to_string))
}

/// `Connection` (contracts/api.md): what the window may see of one; no secrets, its error masked.
fn view(p: &Map<String, Value>, all: &[Value], secrets: &[String], used: &[front::Used], boards: &[(String, String)], claude: &[Value]) -> Value {
    let s = |k: &str| p.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let id = text_of(p.get("id")).unwrap_or("").to_string();
    let u = used.iter().find(|u| u.0 == id);
    let bs = shape::boards_of(p);
    let board_names: Vec<Value> = match &bs {
        Boards::All => Vec::new(),
        Boards::Some(v) => v.iter().map(|slug| json!(boards.iter().find(|(s, _)| s == slug).map_or(slug.as_str(), |(_, n)| n.as_str()))).collect(),
    };
    let status = match text_of(p.get("status")) {
        Some(st @ ("connected" | "pending" | "needs_reconnect")) => st,
        _ => "pending",
    };
    let err = match p.get("error") {
        Some(Value::String(e)) if !e.is_empty() => json!(mask::mask_text(e, secrets)),
        _ => Value::Null,
    };
    // As runs get it (`runs::pick`): only a connected one on for Claude stands in for its claude.ai twin.
    let replaces = if shape::ai_on(p, "claude") && shape::connected(p) { twin_of(p, claude) } else { None };
    json!({
        "id": id,
        "name": s("name"),
        "slug": shape::slug_in(p, all),
        "kind": s("kind"),
        // Runs read this list too: a key in the address (`?api_key=`, a password) is hidden.
        "url": p.get("url").and_then(Value::as_str).map_or(Value::Null, |u| json!(mask::mask_url(u))),
        "status": status,
        "error": err,
        "readOnly": shape::read_only(p),
        "ais": shape::ais_json(shape::ais_of(p)),
        "automations": shape::automations_of(p),
        "boards": bs.to_json(),
        "boardNames": board_names,
        "signedInAt": s("signedInAt"),
        "usedBy": u.map_or(0, |u| u.1),
        "usedByNames": u.map(|u| Value::Array(u.2.clone())).unwrap_or(json!([])),
        "replacesClaude": replaces,
        "movedFrom": s("movedFrom"),
        "createdAt": s("createdAt"),
        "savedAt": p.get("savedAt").filter(|v| !v.is_null()).or_else(|| p.get("createdAt")).cloned().unwrap_or(Value::Null),
    })
}

/// `ClaudeOwn`: one of Claude's own servers, and whether it can be shared with every AI.
fn claude_view(sv: &Map<String, Value>, all: &[Value], found: &[String]) -> Value {
    let t = |k: &str| sv.get(k).and_then(Value::as_str).unwrap_or("");
    let (name, scope, transport, target) = (t("name"), t("scope"), t("transport"), t("target"));
    let online = transport == "http" || transport == "sse";
    let why: Option<String> = if name == "ckanban" {
        Some("This is the board's own tool server.".into())
    } else if scope == "claude.ai" {
        Some("Managed outside the board.".into())
    } else if online {
        if target.starts_with("https://") || target.starts_with("http://127.0.0.1") || target.starts_with("http://localhost") {
            blocked(target, found)
        } else {
            Some("It has no web address the board can sign in to.".into())
        }
    } else if scope == "project" {
        Some("It comes from a project's .mcp.json: the board only starts programs from your own Claude settings.".into())
    } else {
        None
    };
    let shared = all.iter().filter_map(Value::as_object).filter(|p| shape::is_connection(p)).find(|p| {
        if online {
            p.get("url").and_then(Value::as_str).is_some_and(|u| shape::same_address(u, target))
        } else {
            text_of(p.get("claudeName")) == Some(name) || text_of(p.get("fromClaude")) == Some(name)
        }
    });
    json!({
        "name": name,
        "scope": if scope.is_empty() { "user" } else { scope },
        "transport": transport,
        "target": if target.is_empty() { Value::Null } else { json!(mask::mask_url(target)) },
        "status": t("status"),
        "shareable": why.is_none(),
        "why": why,
        "sharedAs": shared.and_then(|p| p.get("id").cloned()).unwrap_or(Value::Null),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn access_is_board_specific_even_for_connected_accounts() {
        use ckanban_board::runs::connectors::{connector_run_options, connector_setting};
        let servers = vec![
            json!({"scope":"claude.ai","name":"claude.ai Slack","status":"connected"}),
            json!({"scope":"claude.ai","name":"claude.ai Gmail","status":"connected"}),
            json!({"scope":"claude.ai","name":"claude.ai Docs","status":"needs_auth"}),
            json!({"scope":"user","name":"local","status":"connected"}),
        ];
        // Gmail appeared after discovery.
        let names = ["Slack".to_string(), "Docs".to_string()];
        let access = |setting: Value, known: bool, hidden: &[String]| {
            let options = connector_run_options(&connector_setting(Some(&setting)), known.then_some(&names));
            teammate_access(&servers, options, hidden)
        };
        assert_eq!(access(json!(["Slack"]), false, &[]), json!([]));
        assert_eq!(access(json!(["Slack"]), true, &[]), json!(["Slack"]));
        assert_eq!(access(json!(["Slack"]), true, &["mcp__claude_ai_Slack".into()]), json!([]));
        assert_eq!(access(json!("none"), true, &[]), json!([]));
        assert_eq!(access(json!("all"), true, &[]), json!(["Slack","Gmail"]));
    }

    #[test]
    fn slack_stays_claude_only() {
        let sv = json!({ "name": "claude.ai Slack", "scope": "claude.ai", "transport": "http", "target": "https://mcp.slack.com/mcp", "status": "connected" });
        let v = claude_view(sv.as_object().unwrap(), &[], &[]);
        assert_eq!(v["shareable"], false);
        assert_eq!(v["why"], "Managed outside the board.");
        let n = json!({ "name": "claude.ai Notion", "scope": "claude.ai", "transport": "http", "target": "https://mcp.notion.com/mcp", "status": "connected" });
        let all = vec![json!({ "id": "c1", "kind": "mcp", "url": "https://mcp.notion.com/mcp/" })];
        let v = claude_view(n.as_object().unwrap(), &all, &[]);
        assert_eq!((v["shareable"].clone(), v["sharedAs"].clone()), (json!(false), json!("c1")));
        let v = claude_view(n.as_object().unwrap(), &[], &["mcp.notion.com".into()]);
        assert_eq!(v["shareable"], false);
        let own = json!({ "name": "ckanban", "scope": "user", "transport": "stdio", "target": "ck mcp" });
        assert_eq!(claude_view(own.as_object().unwrap(), &[], &[])["shareable"], false);
    }

    #[test]
    fn ais_from_a_body() {
        assert_eq!(parse_ais(Some(&json!({ "codex": true })), [false; 4]).unwrap(), [false, true, false, false]);
        assert!(parse_ais(Some(&json!({ "copilot": true })), [false; 4]).is_err());
        assert!(parse_ais(Some(&json!({ "codex": 1 })), [false; 4]).is_err());
        assert!(parse_ais(Some(&json!([])), [false; 4]).is_err());
    }

    #[test]
    fn the_view_has_every_field() {
        let p = json!({ "id": "a", "kind": "mcp", "name": "Linear", "url": "https://mcp.linear.app/mcp", "status": "connected", "error": null, "oauth": { "scope": "read" }, "tokens": { "access": "secret-token-123" }, "createdAt": "x" });
        let claude = vec![json!({ "name": "claude.ai Linear", "scope": "claude.ai", "target": "https://mcp.linear.app/mcp" })];
        let used = vec![("a".to_string(), 2u64, vec![json!("Watch"), json!("Other")])];
        let v = view(p.as_object().unwrap(), &[], &[], &used, &[], &claude);
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys.len(), 19);
        assert_eq!(v["readOnly"], true);
        assert_eq!(v["ais"]["codex"], false);
        assert_eq!(v["boards"], "all");
        // Off for Claude: it replaces nothing.
        assert_eq!(v["replacesClaude"], Value::Null);
        assert_eq!(v["usedBy"], 2);
        assert!(v.get("tokens").is_none());
        let mut on = p.as_object().unwrap().clone();
        on.insert("ais".into(), json!({ "claude": true }));
        assert_eq!(view(&on, &[], &[], &used, &[], &claude)["replacesClaude"], "claude.ai Linear");
        // Not connected (pending, needs sign-in again): Claude keeps the claude.ai connector.
        for st in ["pending", "needs_reconnect"] {
            on.insert("status".into(), json!(st));
            assert_eq!(view(&on, &[], &[], &used, &[], &claude)["replacesClaude"], Value::Null);
        }
        // A key in the address is hidden.
        on.insert("url".into(), json!("https://x.example/mcp?api_key=k3y-in-the-url&team=1"));
        assert_eq!(view(&on, &[], &[], &used, &[], &claude)["url"], "https://x.example/mcp?api_key=***&team=1");
    }
}
