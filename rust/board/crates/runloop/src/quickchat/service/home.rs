//! A board owns the transcript and provider session. Only the profile and global
//! pages travel. No lookup by display name, provider or client-supplied board.
use super::*;
use crate::runloop::handoff::cap_chars;
use crate::team::bots::{Agent, Bot, Page, Profile, Store};
use std::io::{self, Error};

fn number(v: &Value) -> io::Result<u64> {
    v.as_f64()
        .filter(|x| *x >= 0. && x.fract() == 0. && *x < 9007199254740992.)
        .map(|x| x as u64)
        .ok_or_else(|| Error::other("Expected revision"))
}
pub(super) fn count(c: &Map<String, Value>) -> u64 {
    c.get("homeTurns").and_then(|v| number(v).ok()).unwrap_or(0)
}
fn rows(c: &Map<String, Value>) -> u64 {
    c.get("homeRows")
        .and_then(|v| number(v).ok())
        .unwrap_or_else(|| count(c))
}
fn write(path: &std::path::Path, value: &Value) -> io::Result<()> {
    ckanban_core::datafile::write_text(
        path,
        &serde_json::to_vec(value)?,
        ckanban_core::datafile::Replace::Atomic,
        true,
    )?;
    Ok(())
}
pub(super) fn talk(bot: &Bot) -> Talk {
    let p = &bot.profile;
    let mut row = obj(json!(p.agent));
    row.insert("name".into(), json!(p.name));
    row.insert("label".into(), json!(p.label));
    Talk {
        ai: crate::provider::choice::ai_id(&p.agent.provider).expect("validated provider"),
        row: Some(row),
        name: p.label.clone(),
        face: ckanban_core::floating_ais::teammate_id(&bot.id),
        gone: None,
    }
}
impl QuickChats {
    pub(super) fn access(&self, slug: &str, a: &Agent) -> Value {
        let ai = a.provider.as_str();
        let ids = self
            .connections
            .get()
            .map(|c| c.preview_ids(slug, ai))
            .unwrap_or_default();
        let work = self.team.get().map(|t| t.work(ai));
        let local = match ai {
            "claude" | "codex" => Value::Null,
            _ => json!("This Agent cannot confirm tools are off."),
        };
        let outside = match ai {
            "claude" => Value::Null,
            "codex" => {
                json!("Codex routines use only local board content after confirming isolation.")
            }
            _ => local.clone(),
        };
        json!({"agent":a,"connections":ids,"unavailable":work.and_then(|w|w.why),"localRoutineReason":local,"outsideRoutineReason":outside})
    }
    pub(crate) fn bot_request(
        &self,
        slug: &str,
        parts: &[String],
        body: Value,
    ) -> io::Result<Value> {
        let store = Store::new(&self.dir.root);
        let global = store.list(None)?;
        let roster = store.list(Some(slug))?;
        if global.revision != roster.revision {
            return Err(Error::other("Teammate list changed"));
        }
        let rev = || number(&body["revision"]);
        let ais = || self.team.get().map(|t| t.ais()).unwrap_or_default();
        if parts.is_empty() {
            return Ok(
                json!({"revision":global.revision,"bots":roster.bots,"default":roster.default}),
            );
        }
        if parts == ["create"] {
            let p = serde_json::from_value(body["profile"].clone())?;
            let state = super::routines::initial(body.get("routines"))?;
            let id = store.put_configured(rev()?, None, p, &ais(), Some(&state))?;
            return Ok(json!({"id":id,"revision":global.revision+1}));
        }
        let id = &parts[0];
        let bot = roster.select(id)?;
        let profile = &global.select(id)?.profile;
        let cid = format!("home{id}");
        let action = parts.get(1).map(String::as_str).unwrap_or("profile");
        if parts.len() > 2 {
            return Err(Error::other("Unknown action"));
        }
        match action {
            "routines" => self.routine_request(slug, id, body),
            "profile" => {
                // A reply can finish while access and notes load. Capture the file,
                // retry visibility and idle flag together with respect to send/finish.
                let who = self.who(slug);
                let (chat, cursor, idle) = {
                    let _w = self.writes.lock();
                    let saved = self.get(slug, &cid);
                    let cursor = saved.as_ref().map_or(0, |c| count(c));
                    let chat = saved.map(|c| self.view_in(slug, &c, who.as_deref()));
                    let idle = !self.is_running(slug, &cid);
                    (chat, cursor, idle)
                };
                #[cfg(test)]
                AFTER_PROFILE_READ.with(|hook| {
                    if let Some(finish) = hook.take() {
                        finish();
                    }
                });
                Ok(
                    json!({"id":id,"revision":global.revision,"profile":profile,"access":self.access(slug,&bot.profile.agent),
                    "snapshot":store.snapshot(id,slug)?,"chat":chat,
                    "activity":{"idle":idle,"cursor":cursor}}),
                )
            }
            "preview" | "save" => {
                if rev()? != global.revision {
                    return Err(Error::other("Teammate list changed"));
                }
                let next: Profile = serde_json::from_value(body["profile"].clone())?;
                let a = store.effective(id, slug, &next.agent)?;
                let preview = json!({"revision":global.revision,"profile":next,"from":self.access(slug,&bot.profile.agent),"to":self.access(slug,&a)});
                if action == "preview" {
                    return Ok(preview);
                }
                if next.agent != profile.agent && body["confirm"] != preview {
                    return Err(Error::other(
                        "Access changed. Preview and confirm the switch",
                    ));
                }
                store.put(global.revision, Some(id), next, &ais())?;
                Ok(json!({"id":id,"revision":global.revision+1}))
            }
            "message" => {
                let retry = body.get("retry");
                let msg = match retry {
                    Some(token) if token.is_string() && body.get("text").is_none() => self
                        .get(slug, &cid)
                        .and_then(|c| c.get("homePending")?["user"].as_str().map(str::to_owned))
                        .ok_or_else(|| Error::other("The last question changed"))?,
                    Some(_) => return Err(Error::other("Expected only a retry token")),
                    None => body["text"]
                        .as_str()
                        .ok_or_else(|| Error::other("Expected text"))?
                        .to_owned(),
                };
                if !self.is_running(slug, &cid)
                    && let Err(block) = self.ready(&talk(bot))
                {
                    return Ok(json!({"accountBlock":block}));
                }
                let mut fields = obj(
                    json!({"id":cid,"botId":id,"ai":bot.profile.agent.provider,"title":bot.profile.label,"titleState":"home"}),
                );
                if let Some(token) = retry {
                    fields.insert("homeRetry".into(), token.clone());
                }
                self.send_new_on(slug, &msg, fields)
                    .map_err(|e| Error::other(e.message))
            }
            "history" | "edit" | "forget" | "undo" => {
                let page = match body["page"].as_str() {
                    Some("soul") => Page::Soul,
                    Some("memory") => Page::Memory,
                    Some("boardSoul") => Page::BoardSoul(slug),
                    Some("boardMemory") => Page::BoardMemory(slug),
                    _ => return Err(Error::other("Unknown page")),
                };
                let doc = match action {
                    "history" => return store.page_history(id, page, body["before"].as_str()),
                    "undo" => store.undo(id, page, rev()?, number(&body["target"])?)?,
                    _ => store.edit(
                        id,
                        page,
                        rev()?,
                        body["text"]
                            .as_str()
                            .ok_or_else(|| Error::other("Expected text"))?
                            .into(),
                        action == "forget",
                    )?,
                };
                Ok(json!(doc))
            }
            _ => Err(Error::other("Unknown action")),
        }
    }
    fn turn_path(&self, slug: &str, cid: &str, n: u64) -> PathBuf {
        self.chats_dir(slug)
            .join(format!("{cid}.turns"))
            .join(format!("{n}.json"))
    }
    pub(super) fn turn(&self, slug: &str, cid: &str, n: u64) -> io::Result<Value> {
        Ok(serde_json::from_slice(&std::fs::read(
            self.turn_path(slug, cid, n),
        )?)?)
    }
    // Completion files keep their original dense numbering. Only after the
    // first abandoned reply do display positions need a separate index.
    fn history_path(&self, slug: &str, cid: &str, row: u64) -> PathBuf {
        self.turn_path(slug, cid, row)
            .with_file_name(format!("row-{row}.json"))
    }

    pub(super) fn archive_question(
        &self,
        slug: &str,
        cid: &str,
        c: &mut Map<String, Value>,
    ) -> io::Result<()> {
        if let Some(old) = c.get("homePending").filter(|v| v.is_object()) {
            let row = rows(c) + 1;
            write(&self.history_path(slug, cid, row), old)?;
            c.entry("homeIndexedFrom").or_insert(json!(row));
            c.insert("homeRows".into(), json!(row));
            c.shift_remove("homePending");
            c.shift_remove("homeStamp");
        }
        Ok(())
    }

    pub(super) fn begin_question(
        &self,
        slug: &str,
        cid: &str,
        c: &mut Map<String, Value>,
        msg: &str,
        retry: Option<&str>,
    ) -> io::Result<()> {
        let pending = c.get("homePending").filter(|v| v.is_object());
        if let Some(token) = retry {
            if pending.and_then(|t| t["token"].as_str()) != Some(token) {
                return Err(Error::other("The last question changed"));
            }
            // Replay explicitly in a fresh session. A partial provider transcript
            // may be missing, or belong to a different Agent or memory revision.
            c.shift_remove("homeStamp");
        } else {
            self.archive_question(slug, cid, c)?;
            let ms = now_ms() as u64;
            c.insert("homeSourceMs".into(), json!(ms));
            c.insert(
                "homePending".into(),
                json!({"user":msg,"at":now(),"sourceMs":ms}),
            );
        }
        c.get_mut("homePending").unwrap()["token"] = json!(text::random_uuid());
        Ok(())
    }

    fn history_row(&self, slug: &str, cid: &str, c: &Chat, row: u64) -> io::Result<Value> {
        if row > rows(c) {
            return Ok(c["homePending"].clone());
        }
        if row
            < c.get("homeIndexedFrom")
                .and_then(|v| number(v).ok())
                .unwrap_or(u64::MAX)
        {
            return self.turn(slug, cid, row);
        }
        let entry: Value =
            serde_json::from_slice(&std::fs::read(self.history_path(slug, cid, row))?)?;
        if entry.get("turn").is_some() {
            self.turn(slug, cid, number(&entry["turn"])?)
        } else {
            Ok(entry)
        }
    }

    pub(crate) fn home_conversation(
        &self,
        slug: &str,
        cid: &str,
        c: &Chat,
        before: Option<u64>,
        limit: u64,
    ) -> io::Result<Value> {
        let total = (rows(c) + u64::from(c.get("homePending").is_some_and(Value::is_object))) * 2;
        let end = before.unwrap_or(total).min(total);
        let start = end.saturating_sub(limit.clamp(1, 40));
        let mut entries = vec![];
        for i in start / 2..end.div_ceil(2) {
            let t = self.history_row(slug, cid, c, i + 1)?;
            for (j, role) in ["user", "assistant"].into_iter().enumerate() {
                let k = i * 2 + j as u64;
                // A successful card continuation has a reply but no owner message.
                if (start..end).contains(&k) && !(j == 0 && t[role].is_null()) {
                    let mut e = json!({"role":role,"text":t[role],"at":t["at"],"uuid":format!("{cid}-{k}")});
                    if j == 1 && t["assistant"].is_null() {
                        e["incomplete"] = json!(true);
                        e["text"] = json!("Reply incomplete.");
                        if i == rows(c) {
                            e["retry"] = t["token"].clone();
                        }
                    }
                    entries.push(e);
                }
            }
        }
        Ok(json!({"entries":entries,"start":start,"total":total}))
    }
    pub(super) fn record_turn(
        &self,
        slug: &str,
        cid: &str,
        c: &Chat,
        reply: &str,
        patch: &mut Map<String, Value>,
    ) -> io::Result<()> {
        let n = count(c) + 1;
        let input = c.get("homePending").filter(|v| v.is_object());
        let user = input.map(|t| &t["user"]);
        let source = input.and_then(|t| t.get("sourceMs").or_else(|| c.get("homeSourceMs")));
        let t = json!({
            "at":now(), "user":user, "assistant":reply, "provider":c.get("provider"),
            "sourceMs":source.cloned().unwrap_or(json!(0))
        });
        write(&self.turn_path(slug, cid, n), &t)?;
        if c.contains_key("homeIndexedFrom") {
            let row = rows(c) + 1;
            write(&self.history_path(slug, cid, row), &json!({"turn":n}))?;
            patch.insert("homeRows".into(), json!(row));
        }
        patch.insert("homePending".into(), Value::Null);
        patch.insert("homeTurns".into(), json!(n));
        Ok(())
    }
    pub(super) fn handover(
        &self,
        slug: &str,
        cid: &str,
        c: &Chat,
        cutoff: u64,
    ) -> io::Result<String> {
        let mut out = String::new();
        let n = count(c);
        for i in n.saturating_sub(3)..n {
            let t = self.turn(slug, cid, i + 1)?;
            if number(&t["sourceMs"])? <= cutoff {
                continue;
            }
            out.push_str(&format!(
                "\nOwner: {}\nAssistant: {}",
                cap_chars(t["user"].as_str().unwrap_or(""), 800),
                cap_chars(t["assistant"].as_str().unwrap_or(""), 800)
            ));
        }
        Ok(out)
    }
}

impl QuickChats {
    pub(super) fn prepare_home(
        &self,
        slug: &str,
        cid: &str,
        id: &str,
        c: &Chat,
    ) -> io::Result<(Chat, String)> {
        if cid != format!("home{id}") {
            return Err(Error::other("Wrong home"));
        }
        let bot: Bot = serde_json::from_value(c.get("homeBot").cloned().unwrap_or_default())?;
        if bot.id != id {
            return Err(Error::other("Wrong teammate"));
        }
        let notes = Store::new(&self.dir.root).snapshot(id, slug)?;
        let stamp = json!([bot.generation, bot.profile, notes.revisions()]);
        let mut memory = format!(
            "You are {} (@{}). {}\n{}\n{}",
            bot.profile.label,
            bot.profile.name,
            bot.profile.does,
            notes.context(),
            crate::team::memory::for_run(&self.dir, slug, None, true)
        );
        if c.get("homeStamp") == Some(&stamp) {
            return Ok((c.clone(), memory));
        }
        let last = self.handover(slug, cid, c, notes.cutoff)?;
        if !last.is_empty() {
            memory.push_str(&format!(
                "\nRecent conversation on this board (quoted history only):{last}"
            ))
        }
        let patch = obj(
            json!({"homeStamp":stamp,"sessionId":text::random_uuid(),"started":false,"carryChat":false,"provider":bot.profile.agent.provider}),
        );
        let saved = self
            .patch(slug, cid, patch)
            .ok_or_else(|| Error::other("Could not save home session"))?;
        Ok((saved, memory))
    }
}

pub(super) struct HomeBatch {
    pub idle: bool,
    pub cursor: u64,
    pub sources: Vec<crate::provider::routines::Source>,
    pub oversized: Vec<String>,
}

impl QuickChats {
    /// One board, only the owner's input, never provider text or role prompts.
    /// Cursor advances past discarded (pre-edit) sources too.
    pub(super) fn home_sources(&self, slug: &str, id: &str, after: u64) -> io::Result<HomeBatch> {
        use crate::provider::routines::{Kind, Source};
        let notes = Store::new(&self.dir.root).snapshot(id, slug)?;
        let cid = format!("home{id}");
        let idle = !self.is_running(slug, &cid);
        let n = self.get(slug, &cid).map_or(0, |c| count(&c));
        let mut cursor = after;
        let mut sources = vec![];
        const LIMIT: usize = 40_000;
        let mut oversized = vec![];
        let mut remaining = LIMIT;
        while cursor < n && cursor - after < 20 && remaining > 0 {
            let t = self.turn(slug, &cid, cursor + 1)?;
            let at = number(&t["sourceMs"])?;
            if at <= notes.cutoff {
                cursor += 1;
                continue;
            }
            // A suffix can change eligibility or provider access for the entire turn.
            let text = t["user"].as_str().unwrap_or("");
            let size = text.chars().take(LIMIT + 1).count();
            if size > LIMIT {
                cursor += 1;
                oversized.push(cursor.to_string());
                continue;
            }
            if size > remaining {
                break;
            }
            cursor += 1;
            remaining -= size;
            sources.push(Source {
                board: slug.into(),
                id: format!("{cid}/{cursor}"),
                revision: at.to_string(),
                kind: Kind::OwnerChat,
                text: text.into(),
            });
        }
        Ok(HomeBatch {
            idle,
            cursor,
            sources,
            oversized,
        })
    }
}

#[cfg(test)]
thread_local! {
    static AFTER_PROFILE_READ: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
#[tokio::test]
async fn home_profile_limit_finishing_during_read() -> io::Result<()> {
    use super::tests::{SLUG, chats, test_bot};
    let d = tempfile::tempdir()?;
    let c = chats(d.path());
    let id = test_bot(&Store::new(d.path()))?;
    let cid = format!("home{id}");
    let mut chat = obj(json!({"id":cid,"botId":id,"started":true}));
    c.begin_question(SLUG, &cid, &mut chat, "Why?", None)?;
    let token = chat["homePending"]["token"].clone();
    // This current-thread test never yields to the spawned provider task.
    c.start(SLUG, Map::new(), c.save(SLUG, chat), "Why?".into(), None);
    let run = c.runs.lock()[&key(SLUG, &cid)].clone();
    let writer = c.clone();
    AFTER_PROFILE_READ.with(|hook| {
        hook.set(Some(Box::new(move || {
            writer.hold(SLUG, &cid, json!({"error":"limit"}), &limit_resume());
            writer.finished(&run);
        })));
    });
    let profile = || c.bot_request(SLUG, std::slice::from_ref(&id), Value::Null);
    let during = profile()?;
    assert_eq!(during["activity"]["idle"], false, "{during}");
    assert_eq!(during["chat"]["running"], true);
    assert!(during["chat"]["homeRetry"].is_null());
    let after = profile()?;
    assert_eq!(after["activity"]["idle"], true);
    assert_eq!(after["chat"]["accountBlock"]["unsent"], limit_resume());
    assert_eq!(after["chat"]["homeRetry"], token);
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn owner_sources_skip_forgotten_turns_and_stop_at_cursor() -> io::Result<()> {
    use super::tests::{SLUG, chats};
    let d = tempfile::tempdir()?;
    let c = chats(d.path());
    let store = Store::new(d.path());
    let id = super::tests::test_bot(&store)?;
    store.edit(&id, Page::Memory, 0, "".into(), true)?;
    let cutoff = store.snapshot(&id, SLUG)?.cutoff;
    let cid = format!("home{id}");
    c.save(SLUG, obj(json!({"id":cid,"botId":id,"homeTurns":21})));
    for n in 1..=21 {
        let turn = json!({"user":format!("Owner {n}"),"assistant":"Do not learn this","sourceMs":cutoff+n-1});
        ckanban_core::datafile::write_text(
            &c.turn_path(SLUG, &cid, n),
            &serde_json::to_vec(&turn)?,
            ckanban_core::datafile::Replace::Atomic,
            true,
        )?;
    }
    let HomeBatch {
        idle,
        cursor,
        sources: batch,
        ..
    } = c.home_sources(SLUG, &id, 0)?;
    assert!(idle);
    assert_eq!(cursor, 20);
    assert_eq!(batch.len(), 19);
    assert_eq!(batch[0].text, "Owner 2");
    assert_eq!(
        c.home_sources(SLUG, &id, cursor)?.sources[0].text,
        "Owner 21"
    );
    assert!(c.home_sources("elsewhere", &id, 0)?.sources.is_empty());
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn retry_publishes_only_original_owner_input_once_and_respects_edits() -> io::Result<()> {
    use super::tests::{SLUG, chats};
    let d = tempfile::tempdir()?;
    let chats = chats(d.path());
    let store = Store::new(d.path());
    let id = super::tests::test_bot(&store)?;
    let cid = format!("home{id}");
    let mut chat = obj(json!({"id":cid,"botId":id}));
    let question = "  Exact question?  ";
    chats.begin_question(SLUG, &cid, &mut chat, question, None)?;
    chats.save(SLUG, chat.clone());
    assert!(chats.home_sources(SLUG, &id, 0)?.sources.is_empty());
    assert!(
        chats
            .handover(SLUG, &cid, &Arc::new(chat.clone()), 0)?
            .is_empty()
    );
    let source = chat["homeSourceMs"].clone();
    for _ in 0..2 {
        let token = chat["homePending"]["token"].clone();
        chats.begin_question(SLUG, &cid, &mut chat, &limit_resume(), token.as_str())?;
    }
    let mut patch = Map::new();
    chats.record_turn(SLUG, &cid, &Arc::new(chat.clone()), "Answer", &mut patch)?;
    chat.extend(patch);
    chats.save(SLUG, chat.clone());
    let HomeBatch {
        cursor,
        sources: batch,
        ..
    } = chats.home_sources(SLUG, &id, 0)?;
    assert_eq!((cursor, batch.len()), (1, 1));
    assert_eq!(batch[0].text, question);
    assert_eq!(chats.turn(SLUG, &cid, 1)?["sourceMs"], source);
    assert!(chats.home_sources(SLUG, &id, cursor)?.sources.is_empty());
    chats.begin_question(SLUG, &cid, &mut chat, "Before edit", None)?;
    store.edit(&id, Page::Memory, 0, "".into(), true)?;
    let token = chat["homePending"]["token"].clone();
    chats.begin_question(SLUG, &cid, &mut chat, "Before edit", token.as_str())?;
    let mut patch = Map::new();
    chats.record_turn(SLUG, &cid, &Arc::new(chat.clone()), "Later", &mut patch)?;
    chat.extend(patch);
    let saved = chats.save(SLUG, chat);
    let HomeBatch {
        cursor,
        sources: batch,
        ..
    } = chats.home_sources(SLUG, &id, cursor)?;
    assert_eq!((cursor, batch.len()), (2, 0));
    assert!(
        chats
            .handover(SLUG, &cid, &saved, store.snapshot(&id, SLUG)?.cutoff)?
            .is_empty()
    );
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn owner_sources_defer_whole_turns() -> io::Result<()> {
    use super::tests::{SLUG, chats};
    let d = tempfile::tempdir()?;
    let c = chats(d.path());
    let store = Store::new(d.path());
    let id = super::tests::test_bot(&store)?;
    let cutoff = store.snapshot(&id, SLUG)?.cutoff;
    let cid = format!("home{id}");
    c.save(SLUG, obj(json!({"id":cid,"botId":id,"homeTurns":2})));
    for (n, text) in [
        (1, "界".repeat(39990)),
        (2, "abcdefghij\n[private] hidden".into()),
    ] {
        ckanban_core::datafile::write_text(
            &c.turn_path(SLUG, &cid, n),
            &serde_json::to_vec(&json!({"user":text,"sourceMs":cutoff+n}))?,
            ckanban_core::datafile::Replace::Atomic,
            true,
        )?;
    }
    let HomeBatch {
        cursor,
        sources: batch,
        ..
    } = c.home_sources(SLUG, &id, 0)?;
    assert_eq!(
        (
            cursor,
            batch.len(),
            batch.last().unwrap().text.chars().count()
        ),
        (1, 1, 39990)
    );
    Ok(())
}
