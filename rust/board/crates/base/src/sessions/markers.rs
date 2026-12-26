//! What one transcript line means for the ticket chat, ported from Bun's `src/runs/session-markers.ts`: the user's
//! text (board prompts, wakes, huddle messages, slash commands), an assistant reply's board blocks (questions,
//! ticket proposals, mockups, the move and stay markers) and the cards planning-chat tools show.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::cards;
use super::text::{self, TERMINAL_COMMANDS, js_re};
use super::{Obj, js};

/// Marker Claude adds when a Review message only asked for planning; the board moves the card.
pub static MOVE_TO_PLANNING_RE: LazyLock<Regex> =
    LazyLock::new(|| js_re(r#"<ckanban-move\s+to="planning"\s*/?>(?:\s*</ckanban-move>)?"#));
/// A Review/Done chat reply that only proposed something: the card stays in its column.
pub static STAY_RE: LazyLock<Regex> = LazyLock::new(|| js_re(r"<ckanban-stay\s*/?>(?:\s*</ckanban-stay>)?"));

const CONTEXT_TAG: &str = "<ckanban-context";

/// The attribute of a board message the chat never shows: the "carry on" message a Connect box's or key box's answer
/// resumes Claude with. Claude still reads it; the answered box is the only sign in the chat.
pub const HIDDEN_ATTR: &str = "hidden";
/// Its value for a box's resume message.
pub const HIDDEN_RESUME: &str = "resume";

/// A box's resume message as it is sent and stored in the conversation: a board block marked `hidden="resume"`.
pub fn board_resume(text: &str) -> String {
    crate::prompts::js::context("Board: the user answered the box; carry on", text, &[(HIDDEN_ATTR, HIDDEN_RESUME.to_string())])
}

/// The board's message that a conversation goes on with another Claude account (`provider/claude/accounts.rs`).
pub fn account_moved(content: &str) -> bool {
    let tag = content.trim_start().strip_prefix(CONTEXT_TAG).and_then(|t| t.split_once('>')).map_or("", |(tag, _)| tag);
    tag.contains(&format!(" {HIDDEN_ATTR}=\"{}\"", crate::provider::claude::accounts::MOVED))
}

static HIDDEN_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?s)<ckanban-context\b[^>]*\shidden="[^"]*"[^>]*>.*?</ckanban-context>"#).expect("valid regex"));

/// The message without its hidden board blocks, and whether it had any.
pub fn without_hidden(content: &str) -> (std::borrow::Cow<'_, str>, bool) {
    if !content.contains(" hidden=\"") {
        return (std::borrow::Cow::Borrowed(content), false);
    }
    let out = HIDDEN_BLOCK.replace_all(content, "");
    let had = matches!(out, std::borrow::Cow::Owned(_));
    (out, had)
}

fn get<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    v.as_object()?.get(k)
}

/// `typeof v === "string" ? v.trim() : ""`.
fn str_trim(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).map(js::trim).unwrap_or("")
}

/// ask_questions' urgent, why and about, or None when none is set.
pub fn parse_ask_meta(v: &Value) -> Option<Obj> {
    let urgent = get(v, "urgent") == Some(&Value::Bool(true));
    let why = js::cut16(str_trim(get(v, "why")), 300);
    let about: Vec<Value> = match get(v, "about") {
        Some(Value::Array(a)) => {
            a.iter().filter(|x| x.as_str().is_some_and(|s| !js::trim(s).is_empty())).take(20).cloned().collect()
        }
        _ => Vec::new(),
    };
    if !urgent && why.is_empty() && about.is_empty() {
        return None;
    }
    let mut out = Obj::new();
    if urgent {
        out.insert("urgent".into(), true.into());
    }
    if !why.is_empty() {
        out.insert("why".into(), why.into());
    }
    if !about.is_empty() {
        out.insert("about".into(), about.into());
    }
    Some(out)
}

/// End (exclusive byte index) of the JSON object/array starting at `from`, or None when it never closes.
pub fn json_end(text: &str, from: usize) -> Option<usize> {
    let b = text.as_bytes();
    let mut depth = 0i64;
    let mut in_string = false;
    let mut i = from;
    while i < b.len() {
        let c = b[i];
        if in_string {
            if c == b'\\' {
                i += 1;
            } else if c == b'"' {
                in_string = false;
            }
        } else if c == b'"' {
            in_string = true;
        } else if c == b'{' || c == b'[' {
            depth += 1;
        } else if c == b'}' || c == b']' {
            depth -= 1;
            if depth == 0 {
                return Some(i + 1);
            }
        }
        i += 1;
    }
    None
}

static BLOCK_HEAD: LazyLock<Regex> = LazyLock::new(|| js_re(r"^\s*(?:```(?:json)?\s*)?"));
static BLOCK_TAIL: LazyLock<Regex> = LazyLock::new(|| js_re(r"^(?:\s*```)?(?:\s*</[\w-]+>)?"));

/// A parsed block (`raw`: its text, to cut it out). `value` None when no occurrence of the tag parses (then `raw` is
/// the first occurrence).
pub struct Block<T> {
    pub raw: String,
    pub value: Option<T>,
}

/// Find a `<tag>` block and parse its JSON. The JSON's own end decides where the block stops, so a wrong or missing
/// closing tag, or one quoted inside the JSON, doesn't break it; a ```json fence is fine. Each occurrence of the
/// opening tag is tried in order; the first whose content parses wins.
pub fn find_block<T>(text: &str, tag: &str, parse: impl Fn(&Value) -> Option<T>) -> Option<Block<T>> {
    let open = format!("<{tag}>");
    let mut first: Option<String> = None;
    let mut search = 0;
    while let Some(pos) = text[search..].find(&open) {
        let start = search + pos;
        search = start + open.len();
        let after = &text[start + open.len()..];
        let head = BLOCK_HEAD.find(after).map_or(0, |m| m.end());
        let from = start + open.len() + head;
        let end = match text.as_bytes().get(from) {
            Some(b'{' | b'[') => json_end(text, from),
            _ => None,
        };
        let Some(end) = end else {
            first.get_or_insert_with(|| text[start..].to_string());
            continue;
        };
        let tail = BLOCK_TAIL.find(&text[end..]).map_or(0, |m| m.end());
        let raw = &text[start..end + tail];
        let value = serde_json::from_str::<Value>(&text[from..end]).ok().and_then(|v| parse(&v));
        if value.is_some() {
            return Some(Block { raw: raw.to_string(), value });
        }
        first.get_or_insert_with(|| raw.to_string());
    }
    first.map(|raw| Block { raw, value: None })
}

/// The questions of a form (ask_questions or a `<ckanban-questions>` block), or None when any has no text.
pub fn parse_questions(v: &Value) -> Option<Value> {
    let list = v.as_array().filter(|a| !a.is_empty())?;
    let mut qs = Vec::new();
    for q in list {
        let question = js::trim(&js::string_or_empty(get(q, "question"))).to_string();
        if question.is_empty() {
            return None;
        }
        let mut o = Obj::new();
        o.insert("question".into(), question.into());
        let context = str_trim(get(q, "context"));
        if !context.is_empty() {
            o.insert("context".into(), context.into());
        }
        o.insert("multiSelect".into(), js::truthy(get(q, "multiSelect")).into());
        let options: Vec<Value> = match get(q, "options") {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|opt| {
                    let label = js::trim(&js::string_or_empty(get(opt, "label"))).to_string();
                    if label.is_empty() {
                        return None;
                    }
                    let mut x = Obj::new();
                    x.insert("label".into(), label.into());
                    // `description: undefined` in Bun: left out of the JSON.
                    if let Some(d) = get(opt, "description").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                        x.insert("description".into(), d.into());
                    }
                    x.insert("recommended".into(), js::truthy(get(opt, "recommended")).into());
                    if let Some(m) = get(opt, "mockup").and_then(Value::as_str).and_then(text::mockup_name) {
                        x.insert("mockup".into(), m.into());
                    }
                    Some(Value::Object(x))
                })
                .collect(),
            _ => Vec::new(),
        };
        o.insert("options".into(), options.into());
        // Photos as board links only; a local path waits for the tool's `Photo saved:` line (`with_saved_photos`).
        if let Some(images) = get(q, "images").and_then(|r| crate::tickets::photos::shown_images(r, &[])) {
            o.insert("images".into(), images);
        }
        qs.push(Value::Object(o));
    }
    Some(Value::Array(qs))
}

/// A questions card once its tool result arrived: each question's photos again from the call's input, now with the
/// copies the tool saved for local paths. A question left with no photo has no `images` key.
pub fn with_saved_photos(questions: &mut Value, input: &Value, result: &str) {
    let saved = crate::tickets::photos::saved_photos(result);
    if saved.is_empty() {
        return;
    }
    let raw: Vec<&Value> = get(input, "questions").and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
    let Some(shown) = questions.as_array_mut() else { return };
    // parse_questions keeps every question in order (it gives up on the whole card otherwise), so index i matches.
    for (q, r) in shown.iter_mut().zip(raw) {
        let Some(o) = q.as_object_mut() else { continue };
        match get(r, "images").and_then(|x| crate::tickets::photos::shown_images(x, &saved)) {
            Some(images) => o.insert("images".into(), images),
            None => o.remove("images"),
        };
    }
}

/// The board's own send_file tool (`mcp__ckanban__send_file`, or `send_file` as another AI names it).
pub fn is_send_file(name: &str) -> bool {
    name == "send_file" || name.ends_with("ckanban__send_file")
}

static SENT_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?m)^(!?)\[([^\]\n]+)\]\(/api/attachments/([0-9a-f]{{32}}\.(?:{}))\)$", crate::tickets::photos::ext_alt())).unwrap()
});

/// What the ticket chat shows for a send_file call that posted a file (its answer ends with the board link line):
/// the caption, then the file as a photo or a file card. None for a refusal or another tool.
pub fn sent_file_text(name: &str, input: &Value, result: &str) -> Option<String> {
    if !is_send_file(name) {
        return None;
    }
    let m = SENT_FILE.captures_iter(result).last()?;
    let link = format!("{}[{}](/api/attachments/{})", &m[1], &m[2], &m[3]);
    let caption = str_trim(get(input, "caption")).split_whitespace().collect::<Vec<_>>().join(" ");
    let caption = js::cut16(&caption, 1000);
    Some(if caption.is_empty() { link } else { format!("{caption}\n\n{link}") })
}

/// A ticket proposal (title, description, partOf), or None when it has neither title nor description.
pub fn parse_proposal(v: &Value) -> Option<Value> {
    let title = str_trim(get(v, "title"));
    let description = str_trim(get(v, "description"));
    let part_of = match get(v, "partOf") {
        Some(Value::String(s)) if !js::trim(s).is_empty() => {
            let p = js::trim(s);
            Some(if p.eq_ignore_ascii_case("none") { Value::Null } else { p.into() })
        }
        Some(Value::Null) => Some(Value::Null),
        _ => None,
    };
    if title.is_empty() && description.is_empty() {
        return None;
    }
    let mut out = Obj::new();
    out.insert("title".into(), title.into());
    out.insert("description".into(), description.into());
    if let Some(p) = part_of {
        out.insert("partOf".into(), p);
    }
    if get(v, "oneSession") == Some(&Value::Bool(true)) {
        out.insert("oneSession".into(), true.into());
    }
    let teammate = str_trim(get(v, "teammate")).trim_start_matches('@');
    if !teammate.is_empty() {
        out.insert("teammate".into(), teammate.into());
    }
    Some(Value::Object(out))
}

/// Split an assistant text block into visible text + structured blocks. Keys in order: text, questions?, proposal?,
/// mockups?, moved?, unreadable? (an unreadable block stays visible and is flagged), replies? (quick reply buttons).
pub fn assistant_block(input: &str) -> Obj {
    let (input, replies) = text::strip_replies(input);
    let (rest, mockups) = text::strip_mockups(&input);
    let mut out = rest;
    let mut moved = false;
    if MOVE_TO_PLANNING_RE.is_match(&out) {
        moved = true;
        out = MOVE_TO_PLANNING_RE.replace(&out, "").into_owned();
    }
    out = STAY_RE.replace(&out, "").into_owned();
    let mut unreadable: Option<&'static str> = None;
    let mut take = |out: &mut String, tag: &str, kind: &'static str, parse: &dyn Fn(&Value) -> Option<Value>| -> Option<Value> {
        let b = find_block(out, tag, parse)?;
        match b.value {
            None => {
                unreadable.get_or_insert(kind);
                None
            }
            Some(v) => {
                *out = out.replacen(&b.raw, "", 1);
                Some(v)
            }
        }
    };
    let questions = take(&mut out, "ckanban-questions", "questions", &parse_questions);
    let proposal = take(&mut out, "ckanban-ticket", "proposal", &parse_proposal);
    // Planned tickets are retired: an old reply's proposed-tickets block is only cut from the text (no card).
    take(&mut out, "ckanban-tickets", "tickets", &|v: &Value| v.is_array().then(|| v.clone()));
    let mut o = Obj::new();
    o.insert("text".into(), js::trim(&out).into());
    if let Some(q) = questions {
        o.insert("questions".into(), q);
    }
    if let Some(p) = proposal {
        o.insert("proposal".into(), p);
    }
    if !mockups.is_empty() {
        o.insert("mockups".into(), mockups.into());
    }
    if moved {
        o.insert("moved".into(), "planning".into());
    }
    if let Some(u) = unreadable {
        o.insert("unreadable".into(), u.into());
    }
    if !replies.is_empty() {
        o.insert("replies".into(), replies.into());
    }
    o
}

/// The board doesn't move a blocked run to Planning; its reply (up to the next user message) mustn't claim it did.
pub fn drop_blocked_moves(entries: &mut [Value]) {
    let mut drop = Vec::new();
    for (i, e) in entries.iter().enumerate() {
        if !js::truthy(get(e, "moved")) {
            continue;
        }
        for x in &entries[i..] {
            let role = get(x, "role").and_then(Value::as_str);
            if role == Some("user") && !js::truthy(get(x, "huddleId")) {
                break;
            }
            let blocked = role == Some("assistant")
                && get(x, "kind").and_then(Value::as_str) == Some("text")
                && text::parse_result(get(x, "text").and_then(Value::as_str).unwrap_or(""))
                    .is_some_and(|r| get(&r, "status").and_then(Value::as_str) == Some("blocked"));
            if blocked {
                drop.push(i);
                break;
            }
        }
    }
    for i in drop {
        if let Some(o) = entries[i].as_object_mut() {
            o.remove("moved");
        }
    }
}

static PUBLISHED: LazyLock<Regex> =
    LazyLock::new(|| js_re(r"Published (\S+) at (https://claude\.ai/(?:code/)?artifact/[A-Za-z0-9-]+)"));

/// Every `Published <path> at <artifact url>` line in a text, in order: (path, url).
pub fn published(text: &str) -> Vec<(String, String)> {
    PUBLISHED.captures_iter(text).map(|c| (c[1].to_string(), c[2].to_string())).collect()
}

/// Claude Code's artifact MCP tools that publish a version (`mcp__claude-artifacts__…`).
const MCP_PUBLISHERS: [&str; 3] = ["publish_files", "publish_version", "edit_version"];
const MCP_ARTIFACTS: &str = "mcp__claude-artifacts__";

/// The page an artifact MCP publish answered with: (title, url) from the JSON it returns (`{"url": …, "title": …}`),
/// when its url is a claude.ai artifact link.
pub fn published_json(text: &str) -> Option<(String, String)> {
    static URL: LazyLock<Regex> = LazyLock::new(|| js_re(r"^https://claude\.ai/(?:code/)?artifact/[A-Za-z0-9-]+$"));
    let v: Value = serde_json::from_str(text.trim()).or_else(|_| serde_json::from_str(text.lines().next().unwrap_or(""))).ok()?;
    let url = v.get("url").and_then(Value::as_str).filter(|u| URL.is_match(u))?;
    let title = v.get("title").and_then(Value::as_str).filter(|t| !t.trim().is_empty()).unwrap_or("artifact");
    Some((title.trim().to_string(), url.to_string()))
}

/// `/\b<phrase>\b/.test(text)` with JS's ASCII word boundaries (the phrase starts and ends with a word character).
fn has_phrase(text: &str, phrase: &str) -> bool {
    let word = |b: Option<&u8>| b.is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_');
    let b = text.as_bytes();
    text.match_indices(phrase).any(|(i, _)| !word(i.checked_sub(1).and_then(|j| b.get(j))) && !word(b.get(i + phrase.len())))
}

/// `ckanban ticket setup`: its output ends with the setup block the chat draws a row from.
pub fn is_setup_helper(command: &str) -> bool {
    has_phrase(command, "ticket setup")
}

/// `name` is `tool` or ends with `__tool` (`/(?:^|__)tool$/`).
pub fn tool_is(name: &str, tool: &str) -> bool {
    name == tool || name.strip_suffix(tool).is_some_and(|p| p.ends_with("__"))
}

/// A tool call that publishes an artifact (the Artifact tool, Claude Code's artifact MCP publish tools,
/// publish_artifact, or `ckanban artifact publish`).
pub fn is_publisher(block: &Value) -> bool {
    let name = get(block, "name");
    if name.and_then(Value::as_str) == Some("Artifact") || tool_is(&js::string_or_empty(name), "publish_artifact") {
        return true;
    }
    if name.and_then(Value::as_str).and_then(|n| n.strip_prefix(MCP_ARTIFACTS)).is_some_and(|t| MCP_PUBLISHERS.contains(&t)) {
        return true;
    }
    name.and_then(Value::as_str) == Some("Bash")
        && js::at(block, &["input", "command"]).and_then(Value::as_str).is_some_and(|c| has_phrase(c, "artifact publish"))
}

/// A Claude Code built-in typed in a terminal session (/exit, /resume): not part of the ticket chat.
pub fn terminal_only(cmd: Option<&str>) -> bool {
    let Some(cmd) = cmd.filter(|c| !c.is_empty()) else { return false };
    let mut c = cmd.chars();
    c.next();
    TERMINAL_COMMANDS.contains(&c.as_str().split(' ').next().unwrap_or(""))
}

static FROM_TICKET: LazyLock<Regex> =
    LazyLock::new(|| js_re(r#"^Message from ticket (t_[\w-]+) \("((?s:.)*?)"\): ((?s:.)*)$"#));

/// The sender and message of a `Message from ticket <id> ("<title>"): text` line: (ticketId, title, trimmed text).
pub fn from_ticket(text: &str) -> Option<(String, String, String)> {
    let m = FROM_TICKET.captures(text)?;
    Some((m[1].to_string(), m[2].to_string(), js::trim(&m[3]).to_string()))
}

static FROM_CHAT_PAGE: LazyLock<Regex> = LazyLock::new(|| js_re(r"^Message from (?:@[^\s:]+|a teammate) on the Chat page: "));

/// Whether it starts as what a teammate's reply on the Chat page writes to a ticket (`Message from @pip on the Chat page:
/// text`). The user can type these words too: only with the board's `FORM_OPEN_NOTE` do they leave a form open.
pub fn from_chat_page(text: &str) -> bool {
    FROM_CHAT_PAGE.is_match(text)
}

static FROM_AUTOMATION: LazyLock<Regex> =
    LazyLock::new(|| js_re(r#"^Message from automation \("([^"\r\n]*)"\): ((?s:.)*)$"#));

/// The automation's name and the trimmed message of a `Message from automation ("<name>"): text` line.
pub fn from_automation(text: &str) -> Option<(String, String)> {
    let m = FROM_AUTOMATION.captures(text)?;
    Some((m[1].to_string(), js::trim(&m[2]).to_string()))
}

/// The title of the board's note in a message of another ticket, or of a teammate on the Chat page, that leaves the open questions form open
/// (`prompts::chat::form_still_open_note`). The note is the mark: a message without it closes the form above it, so chats
/// from before the note read as they did and an old form never opens again.
pub const FORM_OPEN_NOTE: &str = "Questions form still open";

/// A user message as the chat shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct UserText {
    /// "text" (the user's words) or "board" (a prompt the board sent; instructions hidden).
    pub kind: &'static str,
    pub text: String,
    /// Huddle messages delivered to this ticket's session: the huddle's id.
    pub huddle: Option<String>,
    /// A setup the board ran (the setup block in the board's instructions).
    pub setup: Option<Value>,
    /// A slash command the user ran (its name, without the slash).
    pub command: Option<String>,
    /// A message the board sent by itself: its one-line summary.
    pub wake: Option<String>,
    /// The board told the AI that its questions form is still open (`FORM_OPEN_NOTE`).
    pub form_open: bool,
    /// The colleagues' messages the user passed on in it (`SHARE_ATTR`): their ids.
    pub share: Vec<String>,
}

/// The attribute of a message the user passed on from colleagues on a shared ticket: the ids of what they wrote.
pub const SHARE_ATTR: &str = "share";
static SHARE_IDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"<ckanban-context\b[^>]* share="([^"]*)""#).expect("valid regex"));
/// The ids of the colleagues' messages that `text`, a message with the board's blocks after it, passes on.
pub fn share_ids(text: &str) -> Vec<String> {
    SHARE_IDS.captures_iter(text).flat_map(|c| c[1].split(',').filter(|x| !x.is_empty()).map(str::to_string).collect::<Vec<_>>()).collect()
}
static HUDDLE_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#" huddle="([^"]*)""#).expect("valid regex"));
static WAKE_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#" wake="([^"]*)""#).expect("valid regex"));
static NOTE_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"note="([^"]*)""#).expect("valid regex"));
static NOT_SHOWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(Base directory for this skill|Caveat:|\[Request interrupted)").expect("valid regex"));

fn attr(re: &Regex, s: &str) -> Option<String> {
    re.captures(s).map(|c| c[1].to_string())
}

/// What a user-role transcript message shows in the chat, or None for tool results, wrappers and hook output.
/// `content`: a string or an array of content blocks (anything else gives None).
pub fn user_text(content: &Value) -> Option<UserText> {
    let joined;
    let content: &str = match content {
        Value::Array(a) => {
            if a.iter().any(|c| get(c, "type").and_then(Value::as_str) == Some("tool_result")) {
                return None;
            }
            joined = a
                .iter()
                .map(|c| {
                    if get(c, "type").and_then(Value::as_str) != Some("text") {
                        return String::new();
                    }
                    js::string_or_empty(get(c, "text"))
                })
                .collect::<Vec<_>>()
                .join("\n");
            &joined
        }
        Value::String(s) => s,
        _ => return None,
    };
    let plain = |kind, text: String| UserText { kind, text, huddle: None, setup: None, command: None, wake: None, form_open: false, share: Vec::new() };
    // A box's resume message: never shown (only a setup the same run did stays, as its row).
    let (stripped, hidden) = without_hidden(content);
    let content: &str = &stripped;
    if hidden && js::trim(content.find(CONTEXT_TAG).map_or(content, |c| &content[..c])).is_empty() {
        let setup = content.find(CONTEXT_TAG).and_then(|c| text::parse_setup_block(&content[c..]));
        return setup.map(|setup| UserText { setup: Some(setup), ..plain("board", String::new()) });
    }
    if let Some(ctx) = content.find(CONTEXT_TAG) {
        // Board-sent prompt: show only what the user typed; pure instructions become a short note.
        let typed = js::trim(&content[..ctx]).to_string();
        let tag = match content[ctx..].find('>') {
            Some(gt) => &content[ctx..ctx + gt + 1],
            None => "",
        };
        let setup = text::parse_setup_block(&content[ctx..]);
        let huddle = attr(&HUDDLE_ATTR, tag);
        if let Some(wake) = attr(&WAKE_ATTR, tag) {
            let wake = if wake.is_empty() { "update".into() } else { wake };
            return Some(UserText { setup, wake: Some(wake), ..plain("board", typed) });
        }
        if !typed.is_empty() {
            let form_open = content[ctx..].contains(&format!("{CONTEXT_TAG} note=\"{FORM_OPEN_NOTE}\">"));
            // Any block of the message may carry them: the board's notes of a run can come first.
            let share = share_ids(&content[ctx..]);
            return Some(UserText { setup, huddle: huddle.filter(|h| !h.is_empty()), form_open, share, ..plain("text", typed) });
        }
        let note = attr(&NOTE_ATTR, &content[ctx..]).filter(|n| !n.is_empty());
        return Some(UserText { setup, ..plain("board", note.unwrap_or_else(|| "Board sent instructions".into())) });
    }
    let t = text::without_attachment_note(js::trim(content));
    // A slash command the user ran: Claude Code stores it as tags; show it as typed.
    if let Some(cmd) = text::command_text(t) {
        if terminal_only(Some(&cmd)) {
            return None;
        }
        let name = cmd[1..].split(' ').next().unwrap_or("").to_string();
        return Some(UserText { command: Some(name), ..plain("text", cmd) });
    }
    // Other slash-command wrappers, hook output and skill preambles are stored as user messages too.
    if t.is_empty() || t.starts_with('<') || NOT_SHOWN.is_match(t) {
        return None;
    }
    Some(plain("text", t.to_string()))
}

/// A tool result's text: a string as is, an array's parts joined by lines, anything else "".
pub fn result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|c| match c {
                Value::String(s) => s.clone(),
                _ => js::string_or_empty(get(c, "text")),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn one(k: &str, v: Value) -> Obj {
    let mut o = Obj::new();
    o.insert(k.into(), v);
    o
}

fn with_reason(k: &str, v: Value, reason: &str) -> Obj {
    let mut o = Obj::new();
    o.insert(k.into(), v);
    o.insert("reason".into(), reason.into());
    o
}

/// The form or card a planning-chat tool call shows (keys: questions+ask?, proposal, branch, huddle, deletion,
/// scheduleDeletion, helperRule, teammate, squad, automation, keys), or None for other tools or input that can't be read.
pub fn card_entry(block: &Value) -> Option<Obj> {
    let name = js::string_or_empty(get(block, "name"));
    let input = get(block, "input").unwrap_or(&Value::Null);
    let inp = |k: &str| get(input, k);
    // Only the board's own tool: a same-named tool from another MCP server never passed propose_helper_rule's checks.
    if name == "mcp__ckanban__propose_helper_rule" {
        // A line the tool would refuse shows no card, even before its result arrives.
        let text = cards::helper_line_text(inp("text"));
        if cards::suggested_line_error(&text).is_some() {
            return None;
        }
        let reason = cards::helper_line_text(inp("reason"));
        let mut r = Obj::new();
        r.insert("text".into(), text.into());
        r.insert("reason".into(), js::cut16(&reason, 300).into());
        return Some(one("helperRule", Value::Object(r)));
    }
    if tool_is(&name, "ask_keys") {
        return cards::parse_keys_ask(input).map(|k| one("keys", k));
    }
    if tool_is(&name, "ask_connection") {
        return cards::parse_connect_ask(input).map(|c| one("connect", c));
    }
    if tool_is(&name, "ask_questions") {
        let questions = parse_questions(inp("questions").unwrap_or(&Value::Null))?;
        let mut o = one("questions", questions);
        if let Some(ask) = parse_ask_meta(input) {
            o.insert("ask".into(), Value::Object(ask));
        }
        return Some(o);
    }
    if tool_is(&name, "propose_ticket") {
        return parse_proposal(input).map(|p| one("proposal", p));
    }
    if tool_is(&name, "propose_branch") {
        return Some(one("branch", Value::Object(one("reason", str_trim(inp("reason")).into()))));
    }
    if tool_is(&name, "propose_delete") {
        let mut ids: Vec<Value> = Vec::new();
        if let Some(Value::Array(a)) = inp("ids") {
            for id in a.iter().filter_map(Value::as_str).map(js::trim).filter(|s| !s.is_empty()) {
                if !ids.iter().any(|x| x == id) {
                    ids.push(id.into());
                }
            }
        }
        if ids.is_empty() {
            return None;
        }
        let mut d = with_reason("ids", ids.into(), str_trim(inp("reason")));
        // Waiting jobs Claude proposes to cancel with the delete (true: all of them); the card shows them ticked and
        // only the user's click cancels anything. The card looks the waiting jobs up itself (`GET .../jobs?scheduledBy=`).
        match inp("cancelJobs") {
            Some(Value::Bool(true)) => {
                d.insert("cancelJobs".into(), true.into());
            }
            Some(Value::Array(a)) => {
                let jobs: Vec<Value> = a.iter().filter_map(Value::as_str).map(js::trim).filter(|s| !s.is_empty()).map(Value::from).collect();
                if !jobs.is_empty() {
                    d.insert("cancelJobs".into(), jobs.into());
                }
            }
            _ => {}
        }
        return Some(one("deletion", Value::Object(d)));
    }
    if tool_is(&name, "propose_teammate") {
        return cards::parse_teammate_proposal(input).map(|t| one("teammate", t));
    }
    if tool_is(&name, "propose_squad") {
        return cards::parse_squad_proposal(input).map(|s| one("squad", s));
    }
    if tool_is(&name, "propose_automation") {
        return cards::parse_automation_proposal(input).map(|a| one("automation", a));
    }
    if tool_is(&name, "propose_huddle") {
        // `squad` is the name Claude is told; older calls say `template`.
        let template = [inp("squad"), inp("template")].into_iter().map(str_trim).find(|s| !s.is_empty());
        // With a squad the roster is optional: the card fills in the squad's.
        let roster = match (template, inp("roster")) {
            (Some(_), None) => Value::Array(Vec::new()),
            (_, r) => r.cloned().unwrap_or(Value::Null),
        };
        let empty_with_squad = template.is_some() && roster.as_array().is_some_and(Vec::is_empty);
        if !empty_with_squad && cards::roster_error(&roster, cards::DEFAULT_MAX_PARTICIPANTS).is_some() {
            return None;
        }
        let mut h = Obj::new();
        h.insert("roster".into(), ckanban_core::jsnum::normalize(roster));
        h.insert("reason".into(), str_trim(inp("reason")).into());
        if let Some(t) = template {
            h.insert("template".into(), t.into());
        }
        if let Some(b) = cards::proposed_budget(inp("maxCostUsd")).filter(Value::is_number) {
            h.insert("maxCostUsd".into(), b);
        }
        let topic = js::cut16(str_trim(inp("topic")), cards::TOPIC_MAX);
        if !topic.is_empty() {
            h.insert("topic".into(), topic.into());
        }
        return Some(one("huddle", Value::Object(h)));
    }
    None
}

#[cfg(test)]
mod hidden_tests {
    use super::{board_resume, user_text};
    use serde_json::json;

    #[test]
    fn a_box_resume_message_is_never_shown() {
        let resume = board_resume("Gmail is connected. Carry on.");
        assert!(resume.starts_with("<ckanban-context note=") && resume.contains(r#" hidden="resume">"#) && resume.contains("\nGmail is connected. Carry on.\n"), "{resume}");
        assert_eq!(user_text(&json!(resume)), None);
        // With the board's own instructions after it (a ticket chat's run prompt): still nothing, not a board note.
        let with_rules = format!("{resume}\n\n<ckanban-context note=\"Board rules\">\n# Rules\n</ckanban-context>");
        assert_eq!(user_text(&json!(with_rules)), None);
        // As content blocks, as Claude Code stores a prompt.
        assert_eq!(user_text(&json!([{ "type": "text", "text": resume }])), None);
        // A message the user typed in the same prompt still shows, without the board's part.
        let both = format!("{resume}\n\nwhat about March?");
        let u = user_text(&json!(both)).unwrap();
        assert_eq!((u.kind, u.text.as_str()), ("text", "what about March?"));
        // A setup the same run did keeps its row.
        let setup = format!("{resume}\n\n<ckanban-context note=\"Setup\">\n<ckanban-setup>{{\"command\":\"bun install\"}}</ckanban-setup>\n</ckanban-context>");
        let u = user_text(&json!(setup)).unwrap();
        assert_eq!((u.kind, u.text.as_str()), ("board", ""));
        assert!(u.setup.is_some());
        // Other board blocks are unchanged.
        assert_eq!(user_text(&json!("<ckanban-context note=\"x\">\nbody\n</ckanban-context>")).unwrap().text, "x");
    }
}

#[cfg(test)]
mod tests {
    use super::{SHARE_ATTR, assistant_block, card_entry, is_publisher, published_json, user_text};
    use serde_json::{Value, json};

    fn deletion(input: Value) -> Option<Value> {
        card_entry(&json!({ "type": "tool_use", "name": "mcp__ckanban__propose_delete", "input": input })).and_then(|o| o.get("deletion").cloned())
    }

    #[test]
    fn a_delete_card_carries_the_jobs_claude_proposed_to_cancel() {
        assert_eq!(deletion(json!({ "ids": ["t_1"], "reason": "r" })), Some(json!({ "ids": ["t_1"], "reason": "r" })));
        assert_eq!(deletion(json!({ "ids": ["t_1"], "reason": "r", "cancelJobs": true })), Some(json!({ "ids": ["t_1"], "reason": "r", "cancelJobs": true })));
        assert_eq!(deletion(json!({ "ids": ["t_1"], "reason": "r", "cancelJobs": [" j1 ", ""] })), Some(json!({ "ids": ["t_1"], "reason": "r", "cancelJobs": ["j1"] })));
        assert_eq!(deletion(json!({ "ids": ["t_1"], "reason": "r", "cancelJobs": false })), Some(json!({ "ids": ["t_1"], "reason": "r" })));
    }

    #[test]
    fn assistant_block_keeps_quick_replies() {
        let o = assistant_block("Send this?\n<ckanban-replies>[\"ok send\", \"No\"]</ckanban-replies>\n<ckanban-stay/>");
        assert_eq!(serde_json::Value::Object(o), json!({ "text": "Send this?", "replies": ["ok send", "No"] }));
        let o = assistant_block("Just an answer.");
        assert_eq!(serde_json::Value::Object(o), json!({ "text": "Just an answer." }));
    }

    #[test]
    fn artifact_mcp_publishers() {
        let tool = |name: &str| json!({ "type": "tool_use", "name": name, "input": {} });
        for n in ["mcp__claude-artifacts__publish_files", "mcp__claude-artifacts__publish_version", "mcp__claude-artifacts__edit_version", "Artifact", "mcp__ckanban__publish_artifact"] {
            assert!(is_publisher(&tool(n)), "{n}");
        }
        for n in ["mcp__claude-artifacts__read_artifact", "mcp__claude-artifacts__delete_artifact", "mcp__other__publish_files"] {
            assert!(!is_publisher(&tool(n)), "{n}");
        }
        let url = "https://claude.ai/artifact/QcuktyVTx4jWaPgs7mGiHJ";
        assert_eq!(published_json(&json!({ "slug": "s", "title": "Plan", "url": url }).to_string()), Some(("Plan".into(), url.into())));
        assert_eq!(published_json(&format!("{}\nmore text", json!({ "url": url }))), Some(("artifact".into(), url.into())));
        assert_eq!(published_json(&json!({ "url": "https://evil.example/artifact/x", "title": "t" }).to_string()), None);
        assert_eq!(published_json("Published a.html at https://claude.ai/artifact/x"), None);
    }

    #[test]
    fn a_passed_on_message_names_what_colleagues_wrote() {
        let msg = format!("Passed on from Maya:\n> hi{}", crate::prompts::js::context("Shared ticket", "What they wrote.", &[(SHARE_ATTR, "s_1,s_2".to_string())]));
        let u = user_text(&json!(msg)).unwrap();
        assert_eq!((u.text.as_str(), u.share), ("Passed on from Maya:\n> hi", vec!["s_1".to_string(), "s_2".to_string()]));
        assert!(user_text(&json!("hello share=\"s_1\"")).unwrap().share.is_empty());
    }
}
