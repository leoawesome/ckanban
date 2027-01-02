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
pub(super) fn rows(c: &Map<String, Value>) -> u64 {
    c.get("homeRows")
        .and_then(|v| number(v).ok())
        .unwrap_or_else(|| count(c))
}
/// The replies given on the Chat page; the rest were given in the home chat itself.
pub(super) fn page_turns(c: &Map<String, Value>) -> u64 {
    c.get("homePageTurns").and_then(|v| number(v).ok()).unwrap_or(0)
}
/// The rows a reader sees: the finished ones and the question that still waits for its reply.
pub(super) fn shown_rows(c: &Map<String, Value>) -> u64 {
    rows(c) + u64::from(c.get("homePending").is_some_and(Value::is_object))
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
/// What the user calls a board.
pub(super) fn name_of(slug: &str, profile: &Map<String, Value>) -> String {
    s(profile, "name").filter(|n| !n.is_empty()).unwrap_or(slug).to_string()
}

impl QuickChats {
    /// The teammate's home board with its settings; None without one, and when that board is gone. A small file or two.
    pub fn home_board(&self, bot: &str) -> Option<(String, Map<String, Value>)> {
        let slug = Store::new(&self.dir.root).homes().ok()?.remove(bot)?;
        let profile = self.profile(&slug)?;
        Some((slug, profile))
    }

    /// Board `slug` was deleted: it is nobody's home any more, so a new board of the same name doesn't become it.
    pub fn board_deleted(&self, slug: &str) {
        match self.team.get().map(|t| t.leave_home(slug)) {
            Some(Ok(true)) => self.bus.emit_json(json!({ "type": "core-agent.updated" })),
            Some(Err(e)) => eprintln!("[board] home board {slug}: {}", e.message),
            _ => {}
        }
    }

    /// The same for boards that went while the program was off, or whose `board_deleted` couldn't be saved.
    pub(super) fn drop_lost_homes(&self) {
        let homes: std::collections::BTreeSet<String> = Store::new(&self.dir.root).homes().unwrap_or_default().into_values().collect();
        for slug in homes.iter().filter(|b| self.profile(b).is_none()) {
            self.board_deleted(slug);
        }
    }

    /// Where the next reply of chat `id`, saved on board `slug`, works: a teammate's chat on the Chat page on its home
    /// board, everything else where it is saved. Asked anew for every reply, so a new home needs no move of the chat.
    pub(super) fn works_at(&self, slug: &str, id: &str) -> WorksAt {
        let home = id.strip_prefix("home").filter(|_| self.on_page(slug)).and_then(|bot| self.home_board(bot));
        home.map_or_else(|| WorksAt { slug: slug.into(), home: false }, |(slug, _)| WorksAt { slug, home: true })
    }

    /// The folder this teammate's chat works in now: its running reply's board, else the next one's.
    pub fn page_works_in(&self, slug: &str, bot: &str) -> Option<PathBuf> {
        let cid = page::home_id(bot);
        let now = self.runs.lock().get(&key(slug, &cid)).map(|r| r.at.slug.clone());
        let profile = self.profile(&now.unwrap_or_else(|| self.works_at(slug, &cid).slug))?;
        s(&profile, "path").filter(|p| !p.is_empty()).map(PathBuf::from)
    }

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
        actor: Option<&crate::quickchat::routes::RoutineActor>,
    ) -> io::Result<Value> {
        let store = Store::new(&self.dir.root);
        let global = store.list(None)?;
        // A teammate at home on another board runs there as that board has it.
        let at = parts.first().filter(|_| parts.get(1).is_some_and(|a| a == "message")).map(|id| self.works_at(slug, &page::home_id(id)));
        let roster = store.list(Some(at.as_ref().map_or(slug, |a| &a.slug)))?;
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
            let (id, face_saved) = store.put_configured(rev()?, None, p, &ais(), Some(&state), body.get("face"))?;
            self.bus.emit_json(json!({"type":"avatars.updated"}));
            let mut reply = json!({"id":id,"revision":global.revision+1});
            if body.get("face").is_some() && !face_saved { reply["faceError"] = json!("The teammate joined, but the face could not be saved. Try again in Team."); }
            return Ok(reply);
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
            "appearance" => {
                use crate::team::avatars;
                let fail = |(_, message): (u16, String)| Error::other(message);
                let _lock = avatars::AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner());
                let mut faces = avatars::list_avatars(&self.dir.root).map_err(fail)?;
                let mut current = profile.clone();
                let mut name_error = None;
                let mut face_error = None;
                let mut revision = global.revision;
                if let Some(expected) = body.get("expected") {
                    // Compare this teammate only. The global revision also moves when a neighbour changes.
                    if expected["profile"] != json!(profile) || expected["face"] != faces.get(id).cloned().unwrap_or(Value::Null) {
                        return Err(Error::other("This teammate changed. Reopen Edit to see the latest name and face."));
                    }
                    if let Some(label) = body["label"].as_str().filter(|s| *s != profile.label) {
                        let mut next = profile.clone();
                        next.label = label.trim().to_owned();
                        match store.put(revision, Some(id), next.clone(), &[]) {
                            Ok(_) => {
                                current = next;
                                revision += 1;
                                self.bus.emit_json(json!({"type":"core-agent.updated"}));
                            }
                            Err(e) if e.to_string().to_lowercase().contains("changed") => return Err(Error::other("The list changed. Try Save again.")),
                            Err(e) => name_error = Some(e.to_string()),
                        }
                    }
                    if let Some(look) = body.get("face") {
                        let latest = store.list(None)?;
                        if latest.select(id)?.profile != current {
                            return Err(Error::other("This teammate changed. Reopen Edit to see the latest name and face."));
                        }
                        match avatars::with_avatar(&faces, id, look).and_then(|map| {
                            avatars::save_avatars(&self.dir.root, &map)?;
                            Ok(map)
                        }) {
                            Ok(map) => {
                                faces = map;
                                self.bus.emit_json(json!({"type":"avatars.updated"}));
                            }
                            Err((_, e)) => face_error = Some(e),
                        }
                    }
                }
                let people: Vec<_> = global.bots.iter().map(|b| json!({"id":b.id,"label":b.profile.label})).collect();
                Ok(json!({"revision":revision,"profile":current,"faces":faces,"people":people,"nameError":name_error,"faceError":face_error}))
            }
            "routines" => self.routine_request(slug, id, body, &bot.profile.name, actor),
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
                    "homeBoard":self.home_board(id).map(|(slug, p)| json!({"slug":slug,"name":name_of(&slug, &p)})),
                    "snapshot":store.snapshot(id,slug)?,"chat":chat,
                    "activity":{"idle":idle,"cursor":cursor}}),
                )
            }
            "preview" | "save" => {
                if rev()? != global.revision {
                    return Err(Error::other("Teammate list changed"));
                }
                let next: Profile = serde_json::from_value(body["profile"].clone())?;
                if next.agent.provider != profile.agent.provider && let Some(why) = crate::provider::in_use::refusal(&next.agent.provider) {
                    return Err(Error::other(why));
                }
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
                // Open pages name what each teammate runs on.
                self.bus.emit_json(json!({ "type": "core-agent.updated" }));
                Ok(json!({"id":id,"revision":global.revision+1}))
            }
            // Its Chat page chat works on this board from the next message on; null: on the chats' own board again.
            "home" => {
                let team = self.team.get().ok_or_else(|| Error::other("The board is still starting. Try again in a moment."))?;
                let to = body.get("homeBoard").ok_or_else(|| Error::other("homeBoard must be a board's slug or null"))?;
                team.set_home(id, to).map_err(|e| Error::other(e.message))?;
                self.bus.emit_json(json!({ "type": "core-agent.updated" }));
                Ok(json!({ "homeBoard": self.home_board(id).map(|(slug, p)| json!({"slug":slug,"name":name_of(&slug, &p)})) }))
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
                } else if let Some(reply) = body.get("answers").filter(|a| !a.is_null()) {
                    fields.insert("homeAnswers".into(), reply.clone());
                }
                if let Some(q) = body.get("question").filter(|q| q.is_object() && retry.is_none()) {
                    fields.insert("homeQuestion".into(), q.clone());
                }
                // Only the user's page gets here with a message; it says whether they typed it (`typed`).
                let writer = match retry {
                    Some(_) => self.get(slug, &cid).map(|c| page::asked_by(&c)).unwrap_or_default(),
                    None => self.writer_of(true, &msg, Some(&body)),
                };
                self.send_new_on(slug, &msg, fields, writer)
                    .map_err(|e| Error::other(e.message))
            }
            "history" | "edit" | "forget" | "undo" => {
                let page = match body["page"].as_str() {
                    Some("soul") => Page::Soul,
                    Some("boardSoul") => Page::BoardSoul(slug),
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
        // A Try again kept for after a wake is used up by whatever is asked now: left behind, it would send a later
        // question without a press.
        c.shift_remove("homeRetryNext");
        fresh::wrote(c);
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
            // After a fresh start of this very moment.
            let ms = (now_ms() as u64).max(fresh::since(c) as u64 + 1);
            c.insert("homeSourceMs".into(), json!(ms));
            // How many the user sent, for the reminder about saved questions.
            let asked = c.get("homeAsked").and_then(Value::as_u64).unwrap_or(0) + 1;
            c.insert("homeAsked".into(), json!(asked));
            c.insert(
                "homePending".into(),
                json!({"user":msg,"at":now(),"sourceMs":ms}),
            );
        }
        c.get_mut("homePending").unwrap()["token"] = json!(text::random_uuid());
        Ok(())
    }

    pub(super) fn history_row(&self, slug: &str, cid: &str, c: &Chat, row: u64) -> io::Result<Value> {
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

    /// Writes a finished row again, where it is kept. The caller holds `writes`.
    pub(super) fn write_row(&self, slug: &str, cid: &str, c: &Chat, row: u64, r: &Value) -> io::Result<()> {
        if row < c.get("homeIndexedFrom").and_then(|v| number(v).ok()).unwrap_or(u64::MAX) {
            return write(&self.turn_path(slug, cid, row), r);
        }
        let path = self.history_path(slug, cid, row);
        let entry: Value = serde_json::from_slice(&std::fs::read(&path)?)?;
        match entry.get("turn") {
            Some(n) => write(&self.turn_path(slug, cid, number(n)?), r),
            None => write(&path, r),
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
        let total = shown_rows(c) * 2;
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
        let source = input.and_then(|t| t.get("sourceMs")).or_else(|| c.get("homeSourceMs"));
        let mut t = json!({
            "at":now(), "user":user, "assistant":reply, "provider":c.get("provider"),
            "sourceMs":source.cloned().unwrap_or(json!(0))
        });
        if let Some(q) = input.and_then(|t| t.get(page::ANSWERED)) {
            t[page::ANSWERED] = q.clone();
        }
        if let Some(l) = c.get("homeRowTrips") {
            t["trips"] = l.clone();
        }
        // Cards and steps (`cards.rs`), for the row only as well.
        for (k, v) in c.get("homeRowBeside").and_then(Value::as_object).into_iter().flatten() {
            t[k] = v.clone();
        }
        write(&self.turn_path(slug, cid, n), &t)?;
        if c.contains_key("homeIndexedFrom") {
            let row = rows(c) + 1;
            write(&self.history_path(slug, cid, row), &json!({"turn":n}))?;
            patch.insert("homeRows".into(), json!(row));
        }
        patch.insert("homePending".into(), Value::Null);
        patch.insert("homeTurns".into(), json!(n));
        if fresh::missed(c).is_some() {
            patch.insert("homeMissed".into(), Value::Null);
        }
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
        let cutoff = cutoff.max(fresh::since(c) as u64);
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
        at: &WorksAt,
        cid: &str,
        id: &str,
        c: &Chat,
    ) -> io::Result<(Chat, String, Option<String>)> {
        if cid != format!("home{id}") {
            return Err(Error::other("Wrong home"));
        }
        let bot: Bot = serde_json::from_value(c.get("homeBot").cloned().unwrap_or_default())?;
        if bot.id != id {
            return Err(Error::other("Wrong teammate"));
        }
        let notes = Store::new(&self.dir.root).snapshot(id, &at.slug)?;
        let on_page = self.on_page(slug);
        let mut stamp = json!([bot.generation, bot.profile, notes.revisions()]);
        // Switching the page on or off starts a new session: the page's texts belong to its own turns only.
        if on_page {
            stamp.as_array_mut().expect("made above").push(json!("chat page"));
        }
        // On another board than before it starts anew there: another folder, other tools and another board's memory.
        if at.slug != slug {
            stamp.as_array_mut().expect("made above").push(json!({ "board": at.slug }));
        }
        let mut memory = format!("You are {} (@{}). {}", bot.profile.label, bot.profile.name, bot.profile.does);
        for part in [notes.context(), crate::team::memory::for_run(&self.dir, &at.slug, &bot.profile.agent.provider, None, true)] {
            if !part.is_empty() {
                memory.push_str(&format!("\n{part}"));
            }
        }
        let note = on_page.then(|| self.page_note(slug, id, at));
        if c.get("homeStamp") == Some(&stamp) && !(on_page && page::is_long(c, now_ms())) {
            let note = note.map(|n| self.page_missed(slug, id, c).map(|m| n + &m)).transpose()?;
            return Ok((c.clone(), memory, note));
        }
        if on_page {
            memory.push_str(&self.page_seed(slug, id, c)?);
        }
        let last = if on_page { String::new() } else { self.handover(slug, cid, c, notes.cutoff)? };
        if !last.is_empty() {
            memory.push_str(&format!(
                "\nRecent conversation on this board (quoted history only):{last}"
            ))
        }
        let mut patch = obj(
            json!({"homeStamp":stamp,"sessionId":text::random_uuid(),"started":false,"carryChat":false,"provider":bot.profile.agent.provider}),
        );
        for k in ["homeSize", "homeMissed"] {
            if c.contains_key(k) {
                patch.insert(k.into(), Value::Null);
            }
        }
        let saved = self
            .patch(slug, cid, patch)
            .ok_or_else(|| Error::other("Could not save home session"))?;
        Ok((saved, memory, note))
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
    c.start(SLUG, Map::new(), c.save(SLUG, chat), "Why?".into(), None, Default::default());
    let run = c.runs.lock()[&key(SLUG, &cid)].clone();
    let writer = c.clone();
    AFTER_PROFILE_READ.with(|hook| {
        hook.set(Some(Box::new(move || {
            writer.hold(SLUG, &cid, Map::new(), json!({"error":"limit"}), &limit_resume(), &Default::default());
            writer.finished(&run);
        })));
    });
    let profile = || c.bot_request(SLUG, std::slice::from_ref(&id), Value::Null, None);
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
async fn a_home_chat_carries_the_note_only_once_something_was_written() -> io::Result<()> {
    use super::tests::{SLUG, chats, test_bot};
    let d = tempfile::tempdir()?;
    let c = chats(d.path());
    let store = Store::new(d.path());
    let id = test_bot(&store)?;
    let cid = format!("home{id}");
    let memory = || -> io::Result<String> {
        let bot = store.list(None)?.select(&id)?.clone();
        let chat = c.save(SLUG, obj(json!({"id":cid,"botId":id,"homeBot":bot})));
        Ok(c.prepare_home(SLUG, &c.works_at(SLUG, &cid), &cid, &id, &chat)?.1)
    };
    let none = memory()?;
    assert!(none.starts_with("You are ") && !none.contains("Your own instructions") && !none.ends_with('\n'), "{none}");
    store.edit(&id, Page::Soul, 0, "Speak quietly".into(), false)?;
    assert!(memory()?.contains("Speak quietly"));
    store.edit(&id, Page::Soul, 1, String::new(), false)?;
    let emptied = memory()?;
    assert!(emptied.contains("These replace earlier copies") && !emptied.contains("Speak quietly"), "{emptied}");
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn a_retry_keeps_the_original_question_once_and_an_edit_ends_the_handover() -> io::Result<()> {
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
    assert_eq!(chats.turn(SLUG, &cid, 1)?["user"], question);
    assert_eq!(chats.turn(SLUG, &cid, 1)?["sourceMs"], source);
    assert_eq!(home::count(&chat), 1);
    chats.begin_question(SLUG, &cid, &mut chat, "Before edit", None)?;
    store.edit(&id, Page::Soul, 0, "".into(), true)?;
    let token = chat["homePending"]["token"].clone();
    chats.begin_question(SLUG, &cid, &mut chat, "Before edit", token.as_str())?;
    let mut patch = Map::new();
    chats.record_turn(SLUG, &cid, &Arc::new(chat.clone()), "Later", &mut patch)?;
    chat.extend(patch);
    let saved = chats.save(SLUG, chat);
    assert!(
        chats
            .handover(SLUG, &cid, &saved, store.snapshot(&id, SLUG)?.cutoff)?
            .is_empty()
    );
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn appearance_retries_each_half_and_checks_only_this_teammate() -> io::Result<()> {
    use super::tests::{SLUG, chats, test_bot};
    let d = tempfile::tempdir()?;
    let c = chats(d.path());
    let s = Store::new(d.path());
    let id = test_bot(&s)?;
    let edit = |b| c.bot_request(SLUG, &[id.clone(), "appearance".into()], b, None);
    let expected = |r: &Value| json!({"profile":r["profile"],"face":r["faces"][&id]});
    let first = edit(json!({}))?;
    let mut neighbour = first["profile"].clone();
    neighbour["name"] = json!("blue");
    s.put(2, None, serde_json::from_value(neighbour)?, &[])?;
    let half = edit(json!({"expected":expected(&first),"label":"Rowan","face":{}}))?;
    assert_eq!(half["profile"]["label"], "Rowan");
    assert!(half["faceError"].is_string());
    assert!(edit(json!({"expected":expected(&first),"label":"Late"})).is_err());
    let face = json!({"animal":"beaver","tile":"teal"});
    let other = edit(json!({"expected":expected(&half),"label":"","face":face}))?;
    assert!(other["nameError"].is_string());
    assert_eq!(other["faces"][&id], face);
    assert!(edit(json!({"expected":expected(&half),"label":"Late"})).is_err());
    let saved = edit(json!({"expected":expected(&other),"label":"Ari"}))?;
    assert_eq!(saved["profile"]["label"], "Ari");
    assert_eq!(saved["profile"]["name"], "pip");
    assert_eq!(saved["profile"]["agent"], first["profile"]["agent"]);
    assert_eq!(saved["faces"][&id], face);
    Ok(())
}
