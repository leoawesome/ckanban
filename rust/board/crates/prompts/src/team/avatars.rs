//! Shared by teammate creation and the avatar routes. The file and lock are global.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use ckanban_core::datafile::{formats, write_json};
use regex::Regex;
use serde_json::{Map, Value, json};

type Refusal = (u16, String);
fn bad(msg: impl Into<String>) -> Refusal { (400, msg.into()) }

/// The 3D animals a bot can be, in the order the web picker shows them (keep in step with `web/src/features/avatar/`).
const ANIMALS: [&str; 16] = ["penguin", "lion", "tiger", "fox", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog", "monkey", "cockatoo", "beaver", "elephant"];
/// The tile colours behind the animal, in the picker's order.
const TILES: [&str; 11] = ["black", "white", "cream", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"];
const MAX_AVATARS: usize = 500;
pub const CLAUDE_KEY: &str = "claude";
/// The bots whose entry may hold a display name, each with the name it shows by default (keep in step with the web's
/// `BOT_NAMES` in `web/src/features/avatar/avatarLook.ts`).
pub const NAMED_BOTS: [(&str, &str); 4] = [(CLAUDE_KEY, "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("grok", "Grok")];
const MAX_CLAUDE_NAME: usize = 24;

static AVATAR_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").unwrap());

pub fn is_avatar_name(v: &str) -> bool {
    v.encode_utf16().count() <= 64 && AVATAR_NAME.is_match(v)
}

/// The default name of a bot that may be renamed ("Claude", "Codex"), or None for any other key.
pub fn named_bot(key: &str) -> Option<&'static str> {
    NAMED_BOTS.iter().find(|(k, _)| *k == key).map(|(_, d)| *d)
}

/// `cleanClaudeName`: one line, spaces collapsed, trimmed, at most 24 characters; "" for "Claude" or nothing usable.
pub fn clean_claude_name(v: Option<&Value>) -> String {
    clean_bot_name(v, "Claude")
}

/// `cleanBotName`: as `clean_claude_name`, "" for the bot's own default name (`default`, any case).
pub fn clean_bot_name(v: Option<&Value>, default: &str) -> String {
    let Some(Value::String(s)) = v else { return String::new() };
    let mut one = String::new();
    let mut ctrl = false;
    for c in s.chars() {
        let u = c as u32;
        let is_ctrl = u < 0x20 || (0x7f..=0x9f).contains(&u) || c == '\u{2028}' || c == '\u{2029}';
        if is_ctrl {
            if !ctrl {
                one.push(' ');
            }
            ctrl = true;
            continue;
        }
        ctrl = false;
        if is_format(c) {
            continue;
        }
        one.push(c);
    }
    let squashed = crate::index::text::squash_spaces(&one);
    let trimmed = crate::index::text::js_trim(&squashed);
    let name: String = trimmed.chars().take(MAX_CLAUDE_NAME).collect();
    let name = crate::index::text::js_trim(&name).to_string();
    if name.to_lowercase() == default.to_lowercase() { String::new() } else { name }
}

/// Unicode `Cf` (format) characters a name may carry: soft hyphen, zero-width and direction marks, BOM and the like.
fn is_format(c: char) -> bool {
    matches!(c as u32, 0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x180E | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0xFEFF | 0xFFF9..=0xFFFB | 0xE0001 | 0xE0020..=0xE007F)
}

fn one_of(list: &[&str], v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| list.contains(s)).map(str::to_string)
}

/// One saved look: a known `animal` and `tile` (exact, lowercase values) and, on a named bot's entry only (Claude,
/// Codex), its display name. Everything else, the old cartoon parts included, is dropped; a missing field means that bot's default, which
/// the browser fills in.
pub fn clean_look(v: &Value, key: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    let Value::Object(x) = v else { return out };
    if let Some(a) = one_of(&ANIMALS, x.get("animal")) {
        out.insert("animal".into(), a.into());
    }
    if let Some(t) = one_of(&TILES, x.get("tile")) {
        out.insert("tile".into(), t.into());
    }
    if let Some(default) = key.and_then(named_bot) {
        let name = clean_bot_name(x.get("name"), default);
        if !name.is_empty() {
            out.insert("name".into(), name.into());
        }
    }
    out
}

/// Every saved look cleaned: bad names skipped, empty looks dropped, at most 500.
pub fn clean_avatars(v: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let Value::Object(m) = v else { return out };
    for (name, raw) in m {
        if out.len() >= MAX_AVATARS {
            break;
        }
        if !is_avatar_name(name) {
            continue;
        }
        let look = clean_look(raw, Some(name));
        if !look.is_empty() {
            out.insert(name.clone(), Value::Object(look));
        }
    }
    out
}

/// Serialize the read, modification and replacement of the shared avatar file.
pub static AVATAR_WRITES: Mutex<()> = Mutex::new(());

fn avatars_file(root: &Path) -> PathBuf {
    root.join("avatars.json")
}

/// A damaged entry must not disappear when someone saves an unrelated face.
/// Accept the documented pre-animal cartoon fields during upgrade.
pub fn list_avatars(root: &Path) -> Result<Map<String, Value>, Refusal> {
    let invalid = || (500, "Could not read avatars.json. Check the saved faces before trying again.".to_string());
    let Some(raw) = ckanban_core::datafile::read_settings(&avatars_file(root)).map_err(|_| invalid())? else {
        return Ok(Map::new());
    };
    let entries = raw.as_object().ok_or_else(invalid)?;
    if entries.len() > MAX_AVATARS { return Err(invalid()); }
    let mut result = Map::new();
    for (key, value) in entries {
        let fields = value.as_object().ok_or_else(invalid)?;
        let clean = clean_look(value, Some(key));
        if !is_avatar_name(key) || fields.is_empty() || fields.iter().any(|(k, v)| match k.as_str() {
            "animal" | "tile" | "name" => clean.get(k) != Some(v),
            "face" | "color" | "hair" | "hairColor" | "hat" | "accessory" | "eyes" | "detail" | "background" => !v.is_string(),
            _ => true,
        }) {
            return Err(invalid());
        }
        if !clean.is_empty() { result.insert(key.clone(), Value::Object(clean)); }
    }
    Ok(result)
}

/// Saves the looks cleaned: pretty, final newline, atomic.
pub fn save_avatars(root: &Path, map: &Map<String, Value>) -> Result<(), Refusal> {
    let clean = clean_avatars(&Value::Object(map.clone()));
    let r = write_json(&avatars_file(root), &Value::Object(clean), formats::AVATARS).map_err(|e| (500, e.to_string()));
    BOT_NAMES.lock().unwrap_or_else(|e| e.into_inner()).remove(root);
    r
}

/// Each data folder's named-bot names as last read, so labels that name a ticket's AI don't read the file each time.
/// Cleared by `save_avatars`, the only writer.
static BOT_NAMES: LazyLock<Mutex<HashMap<PathBuf, HashMap<String, String>>>> = LazyLock::new(Default::default);

/// The name the board shows for a named bot (`claude`, `codex`): the user's choice in the avatar editor, else its
/// default ("Claude", "Codex"); the id itself for any other key. As the web's `botName`.
pub fn bot_name(root: &Path, key: &str) -> String {
    let Some(default) = named_bot(key) else { return key.to_string() };
    let lock = || BOT_NAMES.lock().unwrap_or_else(|e| e.into_inner());
    let cached = lock().get(root).map(|names| names.get(key).cloned());
    let name = match cached {
        Some(n) => n,
        None => {
            // Read with the lock let go: the file is small, but the Mac may be slow to open it.
            let Ok(map) = list_avatars(root) else { return default.to_string() };
            let names: HashMap<String, String> = NAMED_BOTS.iter().filter_map(|(k, _)| kept_name(&map, k).map(|n| (k.to_string(), n))).collect();
            let n = names.get(key).cloned();
            lock().insert(root.to_path_buf(), names);
            n
        }
    };
    name.unwrap_or_else(|| default.to_string())
}

fn kept_name(map: &Map<String, Value>, name: &str) -> Option<String> {
    let default = named_bot(name)?;
    let n = clean_bot_name(map.get(name).and_then(|l| l.get("name")), default);
    (!n.is_empty()).then_some(n)
}

/// One bot's look saved; a named bot's display name stays.
pub fn with_avatar(map: &Map<String, Value>, name: &str, look: &Value) -> Result<Map<String, Value>, Refusal> {
    if !is_avatar_name(name) {
        return Err(bad("name may only use lowercase letters, digits and dashes"));
    }
    let mut clean = clean_look(look, Some(name));
    clean.remove("name");
    if clean.is_empty() {
        return Err(bad("nothing to save: pick a known animal or tile"));
    }
    if !map.contains_key(name) && map.len() >= MAX_AVATARS {
        return Err(bad(format!("at most {MAX_AVATARS} avatars can be saved")));
    }
    if let Some(n) = kept_name(map, name) {
        clean.insert("name".into(), n.into());
    }
    let mut out = map.clone();
    out.insert(name.to_string(), Value::Object(clean));
    Ok(out)
}

/// `withoutAvatar`: a named bot's display name stays.
pub fn without_avatar(map: &Map<String, Value>, name: &str) -> Map<String, Value> {
    let kept = kept_name(map, name);
    let mut out = Map::new();
    for (k, v) in map {
        if k != name {
            out.insert(k.clone(), v.clone());
        } else if let Some(n) = &kept {
            out.insert(k.clone(), json!({ "name": n }));
        }
    }
    out
}

/// Claude's display name set or reset; its animal and tile stay.
pub fn with_claude_name(map: &Map<String, Value>, raw: Option<&Value>) -> Result<Map<String, Value>, Refusal> {
    with_bot_name(map, CLAUDE_KEY, raw)
}

/// A named bot's (Claude's, Codex's) display name set or reset; its animal and tile stay.
pub fn with_bot_name(map: &Map<String, Value>, key: &str, raw: Option<&Value>) -> Result<Map<String, Value>, Refusal> {
    let Some(default) = named_bot(key) else { return Err(bad("only Claude and Codex have a name")) };
    if let Some(v) = raw
        && !v.is_null()
        && !v.is_string()
    {
        return Err(bad("name must be text"));
    }
    let name = clean_bot_name(raw, default);
    let mut next = match map.get(key) {
        Some(Value::Object(l)) => l.clone(),
        _ => Map::new(),
    };
    next.remove("name");
    if !name.is_empty() {
        next.insert("name".into(), name.clone().into());
    }
    if !map.contains_key(key) && !name.is_empty() && map.len() >= MAX_AVATARS {
        return Err(bad(format!("at most {MAX_AVATARS} avatars can be saved")));
    }
    let keep = !next.is_empty();
    let mut out = Map::new();
    for (k, v) in map {
        if k != key {
            out.insert(k.clone(), v.clone());
        } else if keep {
            out.insert(k.clone(), Value::Object(next.clone()));
        }
    }
    if keep {
        out.insert(key.into(), Value::Object(next));
    }
    Ok(out)
}

/// The first matching role in the label, handle, then description.
#[derive(serde::Deserialize)]
struct Role {
    animal: &'static str,
    tile: &'static str,
    words: Vec<&'static str>,
}
static ROLES: LazyLock<Vec<Role>> = LazyLock::new(|| serde_json::from_str(include_str!("role-faces.json")).unwrap());

fn role(text: &str) -> Option<(&'static str, &'static str)> {
    text.to_ascii_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).find_map(|word| {
        ROLES.iter().find(|r| r.words.contains(&word)).map(|r| (r.animal, r.tile))
    })
}

// Match avatarLook.ts for unsaved permanent IDs (handleBase takes the first 24 characters).
fn derived(id: &str) -> (&'static str, &'static str) {
    if id == "you" { return ("penguin", "sky"); }
    let id = id.get(..24).unwrap_or(id);
    let base = id.rsplit_once('-').filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).map_or(id, |(base, _)| base);
    let h = base.bytes().fold(0x811c9dc5u32, |h, c| (h ^ c as u32).wrapping_mul(0x01000193)) as usize;
    let animal = ANIMALS[h % 12];
    let tiles = ["black", "white", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"];
    let mut t = h / 12 % tiles.len();
    if matches!((animal, tiles[t]), ("owl", "mint") | ("rabbit", "navy") | ("cat", "coral") | ("penguin", "sky") | ("fox", "navy")) {
        t = (t + 1) % tiles.len();
    }
    (animal, tiles[t])
}

type Used<'a> = std::collections::HashSet<(&'a str, &'a str)>;

fn occupied<'a,'b>(map: &'b Map<String, Value>, others: impl Iterator<Item=&'a str>) -> Used<'b> {
    others.chain(["you"]).map(|key| {
        let (animal, tile) = derived(key);
        let field = |k: &str| map.get(key)?.get(k)?.as_str();
        (field("animal").unwrap_or(animal),
         field("tile").unwrap_or(tile))
    }).collect()
}

fn choose(used: &Used, role: Option<(&str, &str)>) -> Value {
    let (animal, preferred) = role.unwrap_or_else(|| {
        // Keep the setup screen's frog whenever nobody has it.
        if !used.iter().any(|(a, _)| *a == "frog") { return ("frog", "navy"); }
        let a = ANIMALS.into_iter().min_by_key(|a| used.iter().filter(|(other, _)| other == a).count()).unwrap();
        (a, "sky")
    });
    let tile = std::iter::once(preferred).chain(TILES).find(|t| !used.contains(&(animal, *t))).unwrap_or(preferred);
    json!({"animal":animal,"tile":tile})
}

/// Compute once per gallery load. Creation repeats the choice under the write lock.
pub(super) fn previews<'a>(root: &Path, others: impl Iterator<Item=&'a str>) -> Value {
    let map = list_avatars(root).unwrap_or_default();
    let used = occupied(&map, others);
    let mut faces = json!({"unknown":choose(&used, None)});
    for r in ROLES.iter() {
        faces[r.animal] = choose(&used, Some((r.animal, r.tile)));
    }
    faces
}

pub(super) struct NewFace<'a> {
    _lock: std::sync::MutexGuard<'static, ()>,
    root: &'a Path,
    old: Option<Map<String, Value>>,
}

impl NewFace<'_> {
    pub(super) fn finish(self, published: bool) -> Result<(), Refusal> {
        if !published && let Some(old) = self.old { save_avatars(self.root, &old)?; }
        Ok(())
    }
}

/// Publish the face before the teammate becomes visible. Hold the lock only through the local file writes.
pub(super) fn start<'a, 'b>(root: &'a Path, id: &str, label: &str, handle: &str, does: &str,
    picked: Option<&Value>, others: impl Iterator<Item=&'b str>) -> Result<NewFace<'a>, Refusal> {
    let mut pending = NewFace { _lock: AVATAR_WRITES.lock().unwrap_or_else(|e| e.into_inner()), root, old: None };
    let map = list_avatars(root)?;
    if map.contains_key(id) { return Ok(pending); }
    let auto = choose(&occupied(&map, others), [label, handle, does].into_iter().find_map(role));
    let next = with_avatar(&map, id, picked.unwrap_or(&auto))?;
    save_avatars(root, &next)?;
    pending.old = Some(map);
    Ok(pending)
}

#[test]
fn role_faces() {
    for (word, animal) in [("Developer", "monkey"), ("Sales", "cockatoo"), ("support", "cockatoo"),
        ("Architect", "beaver"), ("planner", "beaver"), ("assistant", "elephant"), ("Reviewer", "owl"),
        ("Tester", "cat"), ("Product", "dog"), ("Designer", "rabbit")] {
        assert_eq!(role(word).unwrap().0, animal);
    }
    assert_eq!(derived("demo62"), ("frog", "forest"));
    assert_eq!(role("device"), None);
}
