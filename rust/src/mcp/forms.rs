//! Chat cards and automation setup (src/mcp/form-tools.ts, src/mcp/connection-tools.ts): ask_questions,
//! close_question, propose_ticket, propose_branch, propose_delete, list_connections, connection_tools, test_automation_script.
//! The other tools of those files run on Bun (`ON_BUN` in mod.rs).

use std::collections::HashSet;
use std::path::Path;

use serde_json::{Value, json};

use ckanban_board::tickets::files::{ImageRef, MAX_ATTACHMENT_BYTES, attachment_photo_at, attachments_dir, unwrap_image, MAX_QUESTION_IMAGES, image_ext, image_ref, image_type_of, looks_like_image, photo_saved_line};

use super::client::{HUDDLE_AGENT_ENV, R, err};
use super::js::{self, arr, get, s, sh, t, trim, utf16_len};
use super::workflow::urgency_error;
use super::{Ctx, SHOWN, hidden_tool, req_str, with_you_tool};

const MAX_TITLE: usize = 80;
const MAX_BARE_QUESTION: usize = 200;

pub async fn run(name: &str, a: &Value, cx: &Ctx) -> Option<R<String>> {
    Some(match name {
        "ask_questions" => ask_questions(a, cx).await,
        "close_question" => close_question(a, cx).await,
        "propose_ticket" => propose_ticket(a, cx),
        "propose_branch" => propose_branch(a, cx),
        "propose_delete" => propose_delete(a, cx).await,
        "list_connections" => list_connections(a, cx).await,
        "connection_tools" => connection_tools(a, cx).await,
        "test_automation_script" => test_automation_script(a, cx).await,
        _ => return None,
    })
}

/// isText: a non-blank string.
fn is_text(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| !trim(s).is_empty())
}

/// titleError.
fn title_error(title: Option<&Value>, wher: &str) -> Option<String> {
    if !is_text(title) {
        return Some(format!("{wher}title is required"));
    }
    let n = utf16_len(trim(title.and_then(Value::as_str).unwrap_or("")));
    (n >= MAX_TITLE).then(|| format!("{wher}title must be under {MAX_TITLE} characters (it has {n})"))
}

/// questionsError: what's wrong with ask_questions input, or None. `attachments`: the board's attachments folder.
fn questions_error(a: &Value, attachments: &Path) -> Option<String> {
    if let Some(u) = urgency_error(a) {
        return Some(u.into());
    }
    if let Some(about) = get(a, "about") {
        let ok = about.as_array().is_some_and(|x| x.iter().all(Value::is_string) && x.len() <= 20);
        if !ok {
            return Some("about must be a list of task ids (at most 20)".into());
        }
    }
    let qs = match get(a, "questions").and_then(Value::as_array) {
        Some(q) if !q.is_empty() => q,
        _ => return Some("questions must be a non-empty list".into()),
    };
    for (i, q) in qs.iter().enumerate() {
        let at = format!("question {}: ", i + 1);
        if !is_text(get(q, "question")) {
            return Some(format!("{at}question text is required"));
        }
        if get(q, "context").is_some_and(|c| !c.is_string()) {
            return Some(format!("{at}context must be text"));
        }
        let n = utf16_len(trim(s(q, "question").unwrap_or("")));
        if n > MAX_BARE_QUESTION && !is_text(get(q, "context")) {
            return Some(format!(
                "{at}the question has {n} characters: keep it to one sentence (about 120 characters) and move the background into its \"context\" (what the user should do after picking an option goes in that option's description)"
            ));
        }
        let opts = match get(q, "options").and_then(Value::as_array) {
            Some(o) if (2..=8).contains(&o.len()) => o,
            _ => return Some(format!("{at}give 2-8 options")),
        };
        if opts.iter().any(|o| !is_text(get(o, "label"))) {
            return Some(format!("{at}every option needs a label"));
        }
        let rec = opts.iter().filter(|o| js::is_true(o, "recommended")).count();
        if rec != 1 {
            return Some(format!("{at}mark exactly one option recommended (found {rec})"));
        }
        if get(q, "multiSelect").is_some_and(|m| !m.is_boolean()) {
            return Some(format!("{at}multiSelect must be true or false"));
        }
        if let Some(e) = images_error(i, get(q, "images"), attachments) {
            return Some(e);
        }
    }
    None
}

/// "question 2, image 1: ".
fn image_at(q: usize, k: usize) -> String {
    format!("question {}, image {}: ", q + 1, k + 1)
}

/// A question's `images`, checked without touching files or the board: a list of at most 8 strings, each a board
/// image link, a photo in the board's attachments folder (also inside a full URL) or an absolute path whose name is an
/// image.
fn images_error(q: usize, images: Option<&Value>, attachments: &Path) -> Option<String> {
    let images = images?;
    let Some(list) = images.as_array().filter(|l| l.iter().all(Value::is_string)) else {
        return Some(format!("question {}: images must be a list of photo links or file paths", q + 1));
    };
    if list.len() > MAX_QUESTION_IMAGES {
        return Some(format!("question {}: give at most {MAX_QUESTION_IMAGES} images (found {})", q + 1, list.len()));
    }
    for (k, raw) in list.iter().filter_map(Value::as_str).enumerate() {
        if attachment_photo_at(raw, attachments).is_some() {
            continue;
        }
        match image_ref(raw) {
            ImageRef::Bad => {
                return Some(format!(
                    "{}{raw} is not a photo: give a board image link (/api/attachments/<name> of a png, jpg, gif or webp) or the absolute path of an image file on this Mac",
                    image_at(q, k)
                ));
            }
            ImageRef::Local(p) if image_ext(&p).is_none() => return Some(format!("{}{p} is not an image (use a png, jpg, gif or webp)", image_at(q, k))),
            _ => {}
        }
    }
    None
}

/// A local photo to copy into the board's attachments: its path, image type and the file, open since it was checked.
struct LocalPhoto {
    path: String,
    ext: &'static str,
    content_type: &'static str,
    file: std::fs::File,
}

/// The first bytes the image check needs (a WEBP's mark is at bytes 8 to 11).
const HEAD_BYTES: u64 = 12;

/// Opens and checks one local photo without reading it whole: an existing regular file (checked on the open file, so
/// a path swapped in between can't change it; opened without waiting, so a FIFO can't hang it), not empty, at most
/// 25 MB, whose first bytes are an image of its extension. Blocking.
fn open_photo(path: &str) -> Result<LocalPhoto, String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let ext = image_ext(path).ok_or_else(|| format!("{path} is not an image (use a png, jpg, gif or webp)"))?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("{path} doesn't exist (give the full path of an image file on this Mac)"),
            _ => format!("{path} can't be read ({e})"),
        })?;
    let meta = file.metadata().map_err(|e| format!("{path} can't be read ({e})"))?;
    if !meta.is_file() {
        return Err(format!("{path} is not a file"));
    }
    if meta.len() == 0 {
        return Err(format!("{path} is empty"));
    }
    if meta.len() > MAX_ATTACHMENT_BYTES as u64 {
        return Err(format!("{path} is larger than 25 MB"));
    }
    let mut head = Vec::new();
    (&file).take(HEAD_BYTES).read_to_end(&mut head).map_err(|e| format!("{path} can't be read ({e})"))?;
    if !looks_like_image(ext, &head) {
        return Err(format!("{path} is not a valid {} image (use a png, jpg, gif or webp)", ext.to_uppercase()));
    }
    Ok(LocalPhoto { path: path.to_string(), ext, content_type: image_type_of(ext).unwrap_or("image/png"), file })
}

/// The checked photo's bytes, read from the start with a hard limit: a file that grew past 25 MB since its check is
/// refused, not read whole. Blocking.
fn read_photo(p: &LocalPhoto) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek};
    let path = &p.path;
    let mut f = &p.file;
    f.seek(std::io::SeekFrom::Start(0)).map_err(|e| format!("{path} can't be read ({e})"))?;
    let mut bytes = Vec::new();
    f.take(MAX_ATTACHMENT_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|e| format!("{path} can't be read ({e})"))?;
    if bytes.is_empty() {
        return Err(format!("{path} is empty"));
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!("{path} is larger than 25 MB"));
    }
    if !looks_like_image(p.ext, &bytes) {
        return Err(format!("{path} is not a valid {} image (use a png, jpg, gif or webp)", p.ext.to_uppercase()));
    }
    Ok(bytes)
}

/// Runs blocking file work off the async threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// The questions' photos after `questions_error`: board links must name a stored attachment; local files are checked
/// by their first bytes, then, once every photo passed, read and copied into the attachments one at a time (so at
/// most one photo is in memory). A photo already in the attachments folder (prompts show board links as those paths)
/// is checked the same way but not copied: its line names its own attachment. Ok: the `Photo saved:` lines for the
/// result.
async fn save_photos(a: &Value, cx: &Ctx, attachments: &Path) -> Result<Vec<String>, String> {
    let mut local: Vec<LocalPhoto> = Vec::new();
    let mut lines: Vec<String> = Vec::new();
    for (q, question) in arr(a, "questions").iter().enumerate() {
        for (k, raw) in arr(question, "images").iter().filter_map(Value::as_str).enumerate() {
            if let Some(name) = attachment_photo_at(raw, attachments) {
                let line = photo_saved_line(unwrap_image(raw), &name);
                if !lines.contains(&line) {
                    let path = attachments.join(&name).to_string_lossy().into_owned();
                    let at = image_at(q, k);
                    blocking(move || open_photo(&path).map(drop)).await.map_err(|e| format!("{at}{e}"))?;
                    lines.push(line);
                }
                continue;
            }
            match image_ref(raw) {
                ImageRef::Board(name) => match cx.client.attachment_exists(&name).await {
                    Ok(true) => {}
                    Ok(false) => return Err(format!("{}{raw} is not on the board (no attachment named {name})", image_at(q, k))),
                    Err(_) => return Err(format!("{}{raw} can't be checked: the board isn't answering", image_at(q, k))),
                },
                ImageRef::Local(path) => {
                    if local.iter().any(|p| p.path == path) {
                        continue;
                    }
                    let at = image_at(q, k);
                    local.push(blocking(move || open_photo(&path)).await.map_err(|e| format!("{at}{e}"))?);
                }
                ImageRef::Bad => return Err(format!("{}{raw} is not a photo", image_at(q, k))),
            }
        }
    }
    // A later photo that fails leaves the earlier copies saved: the error lists them so they can be used as links.
    let failed = |lines: &[String], e: String| {
        if lines.is_empty() { e } else { format!("{e}. Already saved on the board (use these links instead of the paths):\n{}", lines.join("\n")) }
    };
    for p in local {
        let path = p.path.clone();
        let content_type = p.content_type;
        let bytes = match blocking(move || read_photo(&p)).await {
            Ok(b) => b,
            Err(e) => return Err(failed(&lines, e)),
        };
        let name = match cx.client.upload_image(content_type, bytes).await {
            Ok(saved) => s(&saved, "url").and_then(|u| u.strip_prefix("/api/attachments/")).unwrap_or("").to_string(),
            Err(e) => return Err(failed(&lines, format!("{path} couldn't be saved on the board: {}", e.text()))),
        };
        if name.is_empty() {
            return Err(failed(&lines, format!("{path} couldn't be saved on the board")));
        }
        lines.push(photo_saved_line(&path, &name));
    }
    Ok(lines)
}

async fn ask_questions(a: &Value, cx: &Ctx) -> R<String> {
    let attachments = attachments_dir(&crate::settings::data_root());
    if let Some(e) = questions_error(a, &attachments) {
        return err(format!("{e}. Fix it and call ask_questions again."));
    }
    let photos = match save_photos(a, cx, &attachments).await {
        Ok(lines) => lines,
        Err(e) => return err(format!("{e}. Fix it and call ask_questions again.")),
    };
    // A task has no card of its own: the board shows its form on the task's step in its main ticket's chat, where the
    // user answers it.
    if let (Some(slug), Some(id)) = (cx.run_profile(), cx.run_ticket()) {
        let tk = cx.client.get_ticket(slug, id).await?;
        if hidden_tool(Some(&tk)) && !with_you_tool(Some(&tk)) {
            cx.client.update_ticket(slug, id, &json!({ "askedUser": true }), cx.run_env()).await?;
        }
    }
    let shown = SHOWN.replacen("a card", "a form", 1);
    Ok(if photos.is_empty() { shown } else { format!("{shown}\n{}", photos.join("\n")) })
}

/// The AI takes its own open question form back (`runloop/once.rs`, `take_back_question`).
async fn close_question(a: &Value, cx: &Ctx) -> R<String> {
    let why = req_str(a, "why")?;
    let (Some(slug), Some(id), None) = (cx.run_profile(), cx.run_ticket(), cx.env.get(HUDDLE_AGENT_ENV)) else {
        return err("close_question works only for the teammate whose own ticket asked, in that ticket's run or chat");
    };
    cx.client.close_question(slug, id, why, cx.run_env()).await?;
    Ok("Taken back: the form now says \"No longer needed\" with your reason, and the user isn't asked for it any more. If they still answer, it comes as a message.".into())
}

/// proposalError.
fn proposal_error(a: &Value) -> Option<String> {
    if get(a, "oneSession").is_some_and(|v| !v.is_boolean()) {
        return Some("oneSession must be true or false".into());
    }
    if get(a, "partOf").is_some_and(|p| !p.is_null() && !is_text(Some(p))) {
        return Some("partOf must be a ticket id, or \"none\" to take the ticket out of its family".into());
    }
    if get(a, "teammate").is_some_and(|v| !v.is_string()) {
        return Some("teammate must be a saved teammate ID".into());
    }
    title_error(get(a, "title"), "").or_else(|| (!is_text(get(a, "description"))).then(|| "description is required".to_string()))
}

fn propose_ticket(a: &Value, cx: &Ctx) -> R<String> {
    if cx.home_chat().is_some() && !is_text(get(a, "profile")) {
        return err("profile is required in this chat: the board the ticket belongs to (list_profiles has their slugs). Call propose_ticket again.");
    }
    if let Some(e) = proposal_error(a) {
        return err(format!("{e}. Fix it and call propose_ticket again."));
    }
    Ok(SHOWN.into())
}

fn propose_branch(a: &Value, cx: &Ctx) -> R<String> {
    if cx.home_chat().is_some() && !is_text(get(a, "ticket")) {
        return err("ticket is required in this chat: the id of the ticket to copy, with its board as profile. Look it up with list_tickets, and ask the user when it isn't clear which one they mean.");
    }
    if get(a, "reason").is_some_and(|r| !r.is_string()) {
        return err("reason must be a string. Fix it and call propose_branch again.");
    }
    Ok(SHOWN.into())
}

async fn propose_delete(a: &Value, cx: &Ctx) -> R<String> {
    let mut ids: Vec<String> = vec![];
    for id in arr(a, "ids").iter().filter_map(Value::as_str).filter(|x| !trim(x).is_empty()).map(|x| trim(x).to_string()) {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return err("ids must be a non-empty list of ticket ids. Fix it and call propose_delete again.");
    }
    if !s(a, "reason").is_some_and(|r| !trim(r).is_empty()) {
        return err("reason is required. Fix it and call propose_delete again.");
    }
    if let Err(m) = super::schedules::cancel_jobs_arg(get(a, "cancelJobs")) {
        return err(format!("{m}. Fix it and call propose_delete again."));
    }
    // Always this chat's board: the card can only delete tickets there. A teammate's own chat is for all of them.
    let none = Value::Object(Default::default());
    let slug = cx.slug(if cx.home_chat().is_some() { a } else { &none }).await?;
    let found = cx.client.tickets_by_ids(&slug, &ids).await?;
    let known: HashSet<String> = arr(&found, "tickets").iter().map(|t| sh(t, "id")).collect();
    let missing: Vec<&String> = ids.iter().filter(|i| !known.contains(*i)).collect();
    let list = missing.iter().map(|m| m.as_str()).collect::<Vec<_>>().join(", ");
    if missing.len() == ids.len() {
        return err(format!("no such ticket on board {slug}: {list}. Check list_tickets."));
    }
    let skipped = if missing.is_empty() { String::new() } else { format!(" Not on board {slug}, shown as skipped: {list}.") };
    // Jobs these tickets scheduled that haven't run: the card lists them, and they stay scheduled unless the user ticks
    // them to cancel (or you passed cancelJobs, which the card shows ticked).
    let found: Vec<String> = ids.iter().filter(|i| known.contains(*i)).cloned().collect();
    let waiting = cx.client.waiting_jobs(&slug, &found).await.unwrap_or(Value::Null);
    let waiting: Vec<&Value> = waiting.as_array().into_iter().flatten().collect();
    let jobs = if waiting.is_empty() {
        String::new()
    } else {
        format!(
            " These tickets scheduled {}: {}. They stay scheduled and run at their time after the delete, unless the user ticks them to cancel on the card; tell the user.",
            super::schedules::jobs_count(waiting.len()),
            super::schedules::jobs_names(&waiting)
        )
    };
    Ok(format!("{SHOWN}{skipped}{jobs}"))
}

/// Whether automations on `slug` may use this connection (from `GET /api/connections`).
fn for_automations_here(c: &Value, slug: Option<&str>) -> bool {
    let on_board = match get(c, "boards") {
        Some(Value::Array(b)) => slug.is_some_and(|sl| b.iter().any(|x| x.as_str() == Some(sl))),
        _ => true,
    };
    c.get("automations") != Some(&Value::Bool(false)) && on_board
}

/// Which AIs a connection is on for, in words ("Claude, Codex"; "no AI").
fn ais_words(c: &Value) -> String {
    let names: Vec<&str> = [("claude", "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("grok", "Grok")]
        .iter()
        .filter(|(id, _)| get(c, "ais").and_then(|a| a.get(*id)) == Some(&Value::Bool(true)))
        .map(|(_, n)| *n)
        .collect();
    if names.is_empty() { "no AI".into() } else { names.join(", ") }
}

async fn list_connections(a: &Value, cx: &Ctx) -> R<String> {
    let (conns, passes, slug) = tokio::join!(cx.client.list_connections(), cx.client.list_passes(), cx.slug(a));
    let all = conns?;
    let passes = passes?;
    let slug = slug.ok();
    let here = |c: &Value| match get(c, "boards") {
        Some(Value::Array(b)) => slug.as_deref().is_some_and(|sl| b.iter().any(|x| x.as_str() == Some(sl))),
        _ => true,
    };
    // This board's connections only (one for other boards isn't this board's to use).
    let own: Vec<String> = arr(&all, "connections")
        .iter()
        .filter(|c| here(c))
        .map(|c| {
            let kind = match s(c, "kind") {
                Some("local") => "program on this computer",
                Some("mcp") => "signed in",
                _ => "key for an MCP server",
            };
            let error = if t(c, "error") { format!(" ({})", sh(c, "error")) } else { String::new() };
            let autos = if for_automations_here(c, slug.as_deref()) { "automations can use it" } else { "OFF for automations: the user turns it on in Connections" };
            let ro = if c.get("readOnly") == Some(&Value::Bool(true)) { ", read only until the user signs in again" } else { "" };
            format!("- {} ({kind}): {}{error}; {autos}; on for {}{ro}", sh(c, "name"), sh(c, "status"), ais_words(c))
        })
        .collect();
    // Keys saved for this board (the Keys tab): scripts read them from their environment variable.
    let keys: Vec<String> = arr(&passes, "passes")
        .iter()
        .filter(|p| s(p, "kind") == Some("key") && !t(p, "url") && t(p, "envName") && (!t(p, "board") || s(p, "board") == slug.as_deref()))
        .map(|p| format!("- {} (key, scripts read it from ${}): {}", sh(p, "name"), sh(p, "envName"), sh(p, "status")))
        .collect();
    let can: Vec<String> = arr(&all, "claude")
        .iter()
        .filter(|sv| sv.get("shareable") == Some(&Value::Bool(true)) && !t(sv, "sharedAs"))
        .map(|sv| {
            let how = if s(sv, "transport") == Some("stdio") { "program on this computer, connects in one click" } else { "online server, the user signs in once through the board" };
            format!("- {}: {how}", sh(sv, "name"))
        })
        .collect();
    let claude_only: Vec<String> = arr(&all, "claude")
        .iter()
        .filter(|sv| sv.get("shareable") == Some(&Value::Bool(false)) && s(sv, "name") != Some("ckanban"))
        .map(|sv| format!("{}{}", sh(sv, "name"), if t(sv, "why") { format!(" ({})", sh(sv, "why")) } else { String::new() }))
        .collect();
    let none = |v: &[String], empty: &str| if v.is_empty() { empty.to_string() } else { v.join("\n") };
    let mut out = format!(
        "Connections on this board (one list for every AI and the automations):\n{}\n\nKeys for this board:\n{}\n\nClaude-only, can be shared with every AI in Connections (propose them in passes with from: \"<name>\"):\n{}",
        none(&own, "(none yet)"),
        none(&keys, "(none)"),
        none(&can, "(none)")
    );
    if !claude_only.is_empty() {
        out.push_str(&format!(
            "\n\nClaude-only connectors that stay so (automations can't use Claude's sign-in; for an online server the board can sign in by itself: propose {{name, url}} with its address): {}",
            claude_only.join(", ")
        ));
    }
    out.push_str("\n\nA service with none of these: a key the user pastes (passes entry with envName; the script reads $ENV_NAME). A key saved for this board with ask_keys can be listed by its name the same way.");
    Ok(out)
}

async fn connection_tools(a: &Value, cx: &Ctx) -> R<String> {
    let (all, slug) = tokio::join!(cx.client.list_connections(), cx.slug(a));
    let all = all?;
    let slug = slug.ok();
    let given = match get(a, "name") {
        None | Some(Value::Null) => String::new(),
        v => js::show(v),
    };
    let wanted = trim(&given).to_lowercase();
    let Some(c) = arr(&all, "connections").iter().find(|x| sh(x, "name").to_lowercase() == wanted || sh(x, "slug") == wanted || sh(x, "id") == trim(&given)) else {
        return err(format!(
            "\"{}\" isn't connected yet: check list_connections, and ask the user to connect it (or propose it with from in propose_automation).",
            js::sh(a, "name")
        ));
    };
    if !for_automations_here(c, slug.as_deref()) {
        let m = format!(
            "{} is off for automations on this board. Ask the user to turn it on in Connections (the ⋯ menu), then call connection_tools again.",
            sh(c, "name")
        );
        return err(super::way_to_connections(&m, cx.on_chat_page().await));
    }
    let tools = cx.client.pass_tools(&sh(c, "id")).await?;
    let lines: Vec<String> = tools
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|t| {
            let d = if js::t(t, "description") { format!(": {}", js::squash_space(&sh(t, "description"))) } else { String::new() };
            format!("- {}{d}", sh(t, "name"))
        })
        .collect();
    Ok(if lines.is_empty() { "(no tools)".into() } else { lines.join("\n") })
}

async fn test_automation_script(a: &Value, cx: &Ctx) -> R<String> {
    let slug = cx.slug(a).await?;
    let script = match get(a, "script") {
        None | Some(Value::Null) => String::new(),
        v => js::show(v),
    };
    let passes: Vec<String> = get(a, "passes").and_then(Value::as_array).map_or(vec![], |p| p.iter().map(|x| js::show(Some(x))).collect());
    let r = cx.client.test_automation(&slug, &script, &passes).await?;
    let items = arr(&r, "items");
    let lines: Vec<String> = items
        .iter()
        .map(|i| {
            let link = if t(i, "link") { format!(" ({})", sh(i, "link")) } else { String::new() };
            let thread = if t(i, "thread") { format!(" thread: {}", sh(i, "thread")) } else { String::new() };
            format!("- [{}] {}{link}{thread}", sh(i, "id"), sh(i, "title"))
        })
        .collect();
    let mut threads: Vec<String> = vec![];
    for i in items.iter().filter(|i| t(i, "thread")) {
        let th = sh(i, "thread");
        if !threads.contains(&th) {
            threads.push(th);
        }
    }
    let found = get(&r, "found").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let mut out = if t(&r, "error") {
        format!("Failed: {}", sh(&r, "error"))
    } else {
        let secs = js::to_fixed(get(&r, "durationMs").and_then(Value::as_f64).unwrap_or(f64::NAN) / 1000.0, 1);
        format!("Found {} item{} in {secs} s.", sh(&r, "found"), if found == 1.0 { "" } else { "s" })
    };
    if !lines.is_empty() {
        out.push_str(&format!("\n{}", lines.join("\n")));
        if found > lines.len() as f64 {
            out.push_str(&format!("\n… and {} more", js::num_str(found - lines.len() as f64)));
        }
    }
    if !items.is_empty() && threads.is_empty() {
        out.push_str("\nNo item has a thread: each one becomes its own ticket. If several can be about the same thing, add thread.");
    }
    if !threads.is_empty() {
        let n = threads.len();
        out.push_str(&format!("\n{n} thread{}: items with the same thread go into one ticket.", if n == 1 { "" } else { "s" }));
    }
    let used = arr(&r, "toolsUsed");
    if !used.is_empty() {
        out.push_str(&format!("\nTools it called: {}", used.iter().map(|x| js::show(Some(x))).collect::<Vec<_>>().join(", ")));
    }
    let stderr = s(&r, "stderr").map(trim).unwrap_or("");
    if !stderr.is_empty() {
        let tail: Vec<&str> = stderr.split('\n').collect();
        let tail = &tail[tail.len().saturating_sub(15)..];
        out.push_str(&format!("\nstderr (end):\n{}", tail.join("\n")));
    }
    Ok(out)
}

#[cfg(test)]
mod photo_tests {
    use super::*;
    use serde_json::json;

    fn ask(images: Value) -> Value {
        json!({ "questions": [{ "question": "Which?", "options": [{ "label": "A", "recommended": true }, { "label": "B" }], "images": images }] })
    }

    #[test]
    fn refuses_photos_that_are_not_images() {
        let png = format!("/api/attachments/{}.png", "a".repeat(32));
        assert_eq!(questions_error(&ask(json!([png, "/Users/me/a.jpeg", "![x](/Users/me/b.webp)"])), Path::new("/nowhere")), None);
        assert_eq!(questions_error(&ask(json!("/a.png")), Path::new("/nowhere")).unwrap(), "question 1: images must be a list of photo links or file paths");
        assert_eq!(questions_error(&ask(json!([1])), Path::new("/nowhere")).unwrap(), "question 1: images must be a list of photo links or file paths");
        assert_eq!(questions_error(&ask(json!(vec![png.clone(); 9])), Path::new("/nowhere")).unwrap(), "question 1: give at most 8 images (found 9)");
        assert_eq!(questions_error(&ask(json!([png, "/x/y.pdf"])), Path::new("/nowhere")).unwrap(), "question 1, image 2: /x/y.pdf is not an image (use a png, jpg, gif or webp)");
        let bad = questions_error(&ask(json!(["shots/a.png"])), Path::new("/nowhere")).unwrap();
        assert!(bad.starts_with("question 1, image 1: shots/a.png is not a photo:"), "{bad}");
        let pdf = format!("/api/attachments/{}.pdf", "b".repeat(32));
        assert!(questions_error(&ask(json!([pdf])), Path::new("/nowhere")).unwrap().contains("is not a photo"));
        assert!(questions_error(&ask(json!(["https://example.com/a.png"])), Path::new("/nowhere")).unwrap().contains("is not a photo"));
        // A photo in the attachments folder wrapped in a full URL is the stored photo; elsewhere such a URL isn't one.
        let wrapped = format!("http://localhost:7777/Users/me/.claude-kanban/attachments/{}.png", "a".repeat(32));
        assert_eq!(questions_error(&ask(json!([wrapped])), Path::new("/Users/me/.claude-kanban/attachments")), None);
        assert!(questions_error(&ask(json!([wrapped])), Path::new("/nowhere")).unwrap().contains("is not a photo"));
    }

    #[test]
    fn reads_only_real_image_files() {
        let dir = std::env::temp_dir().join(format!("ck-photo-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let d = dir.as_path();
        std::fs::create_dir_all(d.join("dir.png")).unwrap();
        let path = |n: &str| d.join(n).to_string_lossy().into_owned();
        let err = |n: &str| open_photo(&path(n)).err().unwrap();
        std::fs::write(d.join("ok.png"), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).unwrap();
        std::fs::write(d.join("fake.png"), b"%PDF-1.4 not a png").unwrap();
        std::fs::write(d.join("empty.jpg"), b"").unwrap();
        let ok = open_photo(&path("ok.png")).ok().unwrap();
        assert_eq!(ok.content_type, "image/png");
        assert_eq!(read_photo(&ok).unwrap(), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
        assert_eq!(err("fake.png"), format!("{} is not a valid PNG image (use a png, jpg, gif or webp)", path("fake.png")));
        assert_eq!(err("empty.jpg"), format!("{} is empty", path("empty.jpg")));
        assert_eq!(err("dir.png"), format!("{} is not a file", path("dir.png")));
        assert!(err("missing.gif").contains("doesn't exist"));

        // Links are followed, and the file they lead to is checked like any other.
        std::os::unix::fs::symlink(d.join("ok.png"), d.join("link.png")).unwrap();
        assert!(open_photo(&path("link.png")).is_ok());
        std::os::unix::fs::symlink(d.join("fake.png"), d.join("link-to-text.png")).unwrap();
        assert_eq!(err("link-to-text.png"), format!("{} is not a valid PNG image (use a png, jpg, gif or webp)", path("link-to-text.png")));
        std::os::unix::fs::symlink(d.join("missing.png"), d.join("dangling.png")).unwrap();
        assert!(err("dangling.png").contains("doesn't exist"));

        // A device or a FIFO is refused without waiting on it.
        std::os::unix::fs::symlink("/dev/zero", d.join("device.png")).unwrap();
        assert_eq!(err("device.png"), format!("{} is not a file", path("device.png")));
        let fifo = std::ffi::CString::new(path("pipe.jpg")).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(err("pipe.jpg"), format!("{} is not a file", path("pipe.jpg")));

        // Over 25 MB is refused before reading (a sparse file: no 25 MB written).
        let big = std::fs::File::create(d.join("big.png")).unwrap();
        big.set_len(MAX_ATTACHMENT_BYTES as u64 + 1).unwrap();
        assert_eq!(err("big.png"), format!("{} is larger than 25 MB", path("big.png")));
        big.set_len(MAX_ATTACHMENT_BYTES as u64).unwrap();
        std::fs::OpenOptions::new().write(true).open(d.join("big.png")).and_then(|mut f| std::io::Write::write_all(&mut f, &[0x89, 0x50, 0x4e, 0x47])).unwrap();
        let max = open_photo(&path("big.png")).ok().unwrap();
        // It grows past 25 MB after its check: the read stops at the limit and refuses it.
        big.set_len(MAX_ATTACHMENT_BYTES as u64 + 10).unwrap();
        assert_eq!(read_photo(&max).err().unwrap(), format!("{} is larger than 25 MB", path("big.png")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
