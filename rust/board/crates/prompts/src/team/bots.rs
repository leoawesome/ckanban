//! Machine-local personal bots. Blocking filesystem API. See contracts/data-files.md.
//! The daemon supplies the authorized board and validates user access before calling.
//! A historical handle never authorizes a private read.
use super::{ai, ai_rows, jsv::Obj, layers, presets, who::Who};
use crate::provider::choice::{AiInfo, ai_id};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

#[cfg(test)]
#[path = "bot_tests.rs"]
mod tests;
#[path = "bot_upgrade.rs"]
mod upgrade;
#[path = "assignment.rs"]
mod assignment;
#[path = "gone.rs"]
mod gone;
#[path = "on_ai.rs"]
mod on_ai;
pub use on_ai::OnAi;

fn bad(s: impl Into<String>) -> io::Error {
    io::Error::other(s.into())
}
fn token() -> io::Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| bad("Cannot generate a teammate ID"))?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}
fn key(s: &str) -> io::Result<&str> {
    if s.is_empty() || !s.bytes().all(|b| (b.is_ascii_lowercase() || b.is_ascii_digit()) || matches!(b, b'-' | b'_')) {
        return Err(bad("Invalid board or teammate key"));
    }
    Ok(s)
}
fn read<T: DeserializeOwned>(path: &Path) -> io::Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn save<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    ckanban_core::datafile::write_text(path, &serde_json::to_vec(value)?, ckanban_core::datafile::Replace::Atomic, true)
}

// Prepare bytes outside the lock. Only the inode check and atomic publish are serialized.
// All writers replace files, so keeping the old descriptor open prevents inode reuse.
fn replace<T: Serialize>(path: &Path, old: Option<&fs::File>, value: &T) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir)?;
    let mut next = NamedTempFile::new_in(dir)?;
    next.write_all(&serde_json::to_vec(value)?)?;
    next.as_file().sync_all()?;
    if let Some(old) = old {
        old.lock()?;
        if old.metadata()?.ino() != fs::metadata(path)?.ino() {
            return Err(bad("Changed meanwhile. Reload and retry"));
        }
        next.persist(path)?;
    } else {
        next.persist_noclobber(path)?;
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Agent {
    pub provider: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    pub label: String,
    pub does: String,
    pub agent: Agent,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Bot {
    pub id: String,
    pub profile: Profile,
    #[serde(default)]
    pub generation: u64,
    // Only the upgrade sets this. Agent changes never change the history mapping.
    origin: Option<String>,
    // Only the upgrade sets this too: which older teammate of the person's own this was. Left out for everybody else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from: Option<From>,
    // Set when it is made, but not for the first teammate. Missing: the first one, one the upgrade brought, or one made
    // before new teammates started off. Those float until the user chooses.
    #[serde(default, rename = "startsOff", skip_serializing_if = "std::ops::Not::not")]
    starts_off: bool,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
struct From {
    /// None: it was one for all boards.
    board: Option<String>,
    name: String,
}
#[derive(Serialize, Deserialize)]
struct Index {
    #[serde(default)]
    routing: assignment::Routing,
    version: u32,
    revision: u64,
    enabled: bool,
    upgraded: bool,
    bots: Vec<Bot>,
    /// Deleted ones (`gone.rs`), so old work still says who did it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    gone: Vec<gone::Gone>,
}
#[derive(Serialize, Deserialize, Default)]
struct Scope {
    rows: Vec<Obj>,
    settings: Obj,
    // Original aiOf -> board's execution settings.
    overrides: std::collections::BTreeMap<String, Agent>,
}
#[derive(Debug)]
pub struct Roster {
    pub revision: u64,
    pub upgraded: bool,
    pub bots: Vec<Bot>,
    pub default: Option<String>,
}
impl Roster {
    pub fn select(&self, id: &str) -> io::Result<&Bot> {
        self.bots.iter().find(|b| b.id == id).ok_or_else(|| bad("Choose an available teammate"))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
pub struct Document {
    pub revision: u64,
    pub text: String,
}
#[derive(Clone,Copy)]
pub enum Page<'a> {
    Soul,
    BoardSoul(&'a str),
    /// What the user told it to keep for the Chat page. Not part of `Snapshot`: only that page's turns get it.
    ChatPage,
}
pub struct Role {
    pub name: String,
    pub label: Option<String>,
    pub prompt: String,
}

#[derive(Clone)]
pub struct Store(PathBuf);
impl Store {
    pub fn new(root: &Path) -> Self {
        Self(root.join("bots-v1"))
    }
    fn path(&self) -> PathBuf {
        self.0.join("active")
    }
    fn index(&self) -> io::Result<(fs::File, Index)> {
        let mut f = fs::File::open(self.path().join("index.json"))?;
        let index: Index = serde_json::from_reader(&mut f)?;
        if index.version != 1 || index.revision == 0 {
            return Err(bad("Unknown teammate store version"));
        }
        let mut ids = std::collections::HashSet::new();
        let mut names = std::collections::HashSet::new();
        for b in &index.bots {
            if b.id.len() != 32
                || !b.id.bytes().all(|c| c.is_ascii_hexdigit())
                || !ids.insert(&b.id)
                || !names.insert(key(&b.profile.name)?)
                || ai_id(&b.profile.agent.provider).is_none()
                || !self.path().join(&b.id).is_dir()
            {
                return Err(bad("Incomplete teammate store"));
            }
        }
        // Their handles may be somebody else's by now, their ids never.
        if !index.gone.iter().all(|g| ids.insert(&g.bot.id)) {
            return Err(bad("Incomplete teammate store"));
        }
        Ok((f, index))
    }
    /// Prevent a rename, hide or Agent change between final validation and publication.
    pub fn guard_revision(&self, revision:u64)->io::Result<fs::File>{
        use std::os::unix::fs::MetadataExt;
        let (file,index)=self.index()?;
        file.lock_shared()?;
        if !index.enabled || index.revision!=revision ||
            file.metadata()?.ino()!=fs::metadata(self.path().join("index.json"))?.ino() {
            return Err(bad("Teammate settings changed"));
        }
        Ok(file)
    }
    fn current(&self) -> io::Result<Index> {
        let (_, i) = self.index()?;
        if !i.enabled {
            return Err(bad("Personal teammates are disabled"));
        }
        Ok(i)
    }
    fn scope(&self, board: Option<&str>) -> io::Result<Scope> {
        let mut path = self.path().join("backup");
        if board == Some(super::store::NO_BOARD) {
            return Ok(Scope::default());
        }
        if let Some(slug) = board {
            path = path.join("profiles").join(key(slug)?);
            if !path.try_exists()? {
                return Ok(Scope::default());
            }
        }
        read(&path.join("scope.json"))
    }
    fn history(&self, slug: &str) -> io::Result<Who> {
        let g = self.scope(None)?;
        let b = self.scope(Some(slug))?;
        Ok(Who::new(layers::merge_layers(&[], &g.rows, &b.rows), Some(&g.settings), Some(&b.settings)))
    }
    /// Old desks only. Missing owners stay missing, including explicit provider-only assignments.
    pub fn owner(&self, slug: &str, name: Option<&str>, since: &str, provider: Option<&str>) -> io::Result<Option<Obj>> {
        self.index()?;
        let w = self.history(slug)?;
        Ok(match (name, provider) {
            (Some(n), _) => w.named(n, since),
            (_, Some(a)) => w.of_ai(a),
            _ => w.default(),
        }
        .cloned())
    }
    /// Bind only an original AI row returned by owner(), never a reused name
    /// or a custom role running on the same provider.
    pub fn original_id(&self, row: &Obj) -> io::Result<Option<String>> {
        let Some(a) = presets::ai_of(row) else { return Ok(None) };
        Ok(self.index()?.1.bots.into_iter().find(|b| b.origin.as_deref() == Some(a)).map(|b| b.id))
    }
    pub fn roles(&self, slug: &str) -> io::Result<Vec<Role>> {
        self.current()?;
        let rows = layers::merge_layers(presets::builtins(), &self.scope(None)?.rows, &self.scope(Some(slug))?.rows);
        Ok(rows
            .iter()
            .filter(|r| presets::ai_of(r).is_none())
            .filter_map(|r| {
                Some(Role {
                    name: r.get("name")?.as_str()?.into(),
                    label: r.get("label").and_then(Value::as_str).map(str::to_owned),
                    prompt: presets::own_prompt(r)?.into(),
                })
            })
            .collect())
    }
    pub(super) fn face_previews(&self) -> io::Result<Value> {
        let i = self.current()?;
        Ok(super::avatars::previews(self.0.parent().unwrap(), i.bots.iter().map(|b| b.id.as_str())))
    }
    /// None reads the shared profile for editing. A board reads effective execution settings.
    pub fn list(&self, slug: Option<&str>) -> io::Result<Roster> {
        let i = self.current()?;
        let g = self.scope(None)?;
        let b = match slug {
            Some(_) => self.scope(slug)?,
            None => Scope::default(),
        };
        Ok(Self::project(i, slug, &g, &b, false))
    }
    /// Every teammate's name as people read it, by its id; hidden ones too.
    pub fn labels(&self) -> io::Result<std::collections::BTreeMap<String, String>> {
        Ok(self.current()?.bots.into_iter().map(|b| (b.id, Some(b.profile.label).filter(|l| !l.trim().is_empty()).unwrap_or(b.profile.name))).collect())
    }
    /// Everybody on what they run on board `slug`, with the default one of all boards.
    pub fn list_on(&self, slug: &str) -> io::Result<Roster> {
        let i = self.current()?;
        let g = self.scope(None)?;
        let b = self.scope(Some(slug))?;
        let default = Self::default_id(&i, None, &g, &Scope::default());
        Ok(Roster { default, ..Self::project(i, Some(slug), &g, &b, false) })
    }
    fn default_id(i: &Index, slug: Option<&str>, g: &Scope, b: &Scope) -> Option<String> {
        // A stored null explicitly clears an inherited migration override.
        let local = slug.and_then(|s| i.routing.boards.get(s));
        if let Some(Some(n)) = local {
            return Some(n.clone());
        }
        let shared = |k: &str| g.settings.get(k).and_then(Value::as_str);
        let board = |k: &str| b.settings.get(k).and_then(Value::as_str);
        let local_name = if local.is_some() {
            None
        } else if shared("coreAgent").is_some() {
            board("coreOverride")
        } else {
            board("defaultTeammate")
        };
        if local_name.is_none() && i.routing.core.is_some() {
            return i.routing.core.clone();
        }
        let empty = Scope::default();
        let b = if local.is_some() { &empty } else { b };
        let w = Who::new(layers::merge_layers(&[], &g.rows, &b.rows), Some(&g.settings), Some(&b.settings));
        let name = local_name.or_else(|| shared("coreAgent")).or_else(|| shared("default"));
        let row = match name {
            Some(n) => w.get(n),
            None => w.default(),
        }?;
        let a = presets::ai_of(row)?;
        i.bots.iter().find(|x| x.origin.as_deref() == Some(a)).map(|x| x.id.clone())
    }
    fn project(mut i: Index, slug: Option<&str>, g: &Scope, b: &Scope, all: bool) -> Roster {
        let default = Self::default_id(&i, slug, g, b);
        if !all {
            i.bots.retain(|b| !i.routing.hidden.contains(&b.id))
        }
        for bot in &mut i.bots {
            if let Some(origin) = &bot.origin {
                if bot.profile.agent.provider == *origin {
                    if let Some(agent) = b.overrides.get(origin) {
                        bot.profile.agent = agent.clone()
                    }
                }
            }
        }
        Roster {
            revision: i.revision,
            upgraded: i.upgraded,
            bots: i.bots,
            default,
        }
    }
    pub fn effective(&self,id:&str,slug:&str,agent:&Agent)->io::Result<Agent>{
        let i=self.current()?;
        let bot=i.bots.iter().find(|b|b.id==id).ok_or_else(||bad("Unknown teammate"))?;
        if bot.origin.as_ref()==Some(&agent.provider) {
            if let Some(a)=self.scope(Some(slug))?.overrides.remove(&agent.provider){return Ok(a)}
        }
        Ok(agent.clone())
    }
    fn change(&self, revision: u64, f: impl FnOnce(&mut Index) -> io::Result<()>) -> io::Result<()> {
        let (old, mut i) = self.index()?;
        if revision != i.revision {
            return Err(bad("Teammate list changed"));
        }
        f(&mut i)?;
        i.revision = i.revision.checked_add(1).ok_or_else(|| bad("Invalid revision"))?;
        replace(&self.path().join("index.json"), Some(&old), &i)
    }
    /// Reversible routing switch. Does not restore stale settings or overwrite any work.
    pub fn enable(&self, revision: u64, enabled: bool) -> io::Result<()> {
        self.change(revision, |i| {
            i.enabled = enabled;
            Ok(())
        })
    }
    pub fn status(&self) -> io::Result<(u64, bool)> {
        let (_, i) = self.index()?;
        Ok((i.revision, i.enabled))
    }
    /// None explicitly creates one bot. An edit must name a current ID.
    pub fn put(&self, revision: u64, id: Option<&str>, p: Profile, ais: &[AiInfo]) -> io::Result<String> {
        self.put_configured(revision,id,p,ais,None,None).map(|(id, _)| id)
    }
    pub fn put_configured(&self, revision:u64, id:Option<&str>, p:Profile, ais:&[AiInfo], routines:Option<&Value>, face:Option<&Value>) -> io::Result<(String, bool)> {
        self.put_profile_at(revision, id, p, ais, routines, None, None, None, face)
    }
    pub(super) fn put_profile(&self, revision:u64, id:Option<&str>, p:Profile, ais:&[AiInfo], routines:Option<&Value>, soul:Option<&str>, by:Option<&str>) -> io::Result<String> {
        self.put_profile_at(revision, id, p, ais, routines, soul, by, None, None).map(|(id, _)| id)
    }
    /// `home`: None leaves its home board as it is, `Some(None)` takes it away. In the same write as the profile.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn put_profile_at(&self, revision:u64, id:Option<&str>, mut p:Profile, ais:&[AiInfo], routines:Option<&Value>, soul:Option<&str>, by:Option<&str>, home:Option<Option<String>>, face:Option<&Value>) -> io::Result<(String, bool)> {
        let id_out = match id {
            Some(id) => id.to_owned(),
            None => token()?,
        };
        if soul.is_some_and(|t| t.len() > pages::MAX_PAGE) {
            return Err(bad("Page exceeds 64000 bytes"));
        }
        let root = self.0.parent().unwrap();
        // Keep a failed index compare-and-swap from leaving a face for a nonexistent id.
        let mut added = None;
        let result = self.change(revision, |i| {
            if !i.enabled
                || p.name.is_empty()
                || p.name.len() > 24
                || presets::preset_name(&p.name) != p.name
                || presets::is_reserved(&p.name)
                || p.label.trim().is_empty()
                || p.label.chars().count() > presets::MAX_LABEL
                || p.does.chars().count() > presets::MAX_DOES
                || ai_id(&p.agent.provider).is_none()
                || i.bots.iter().any(|b| b.profile.name == p.name && b.id != id_out)
            {
                return Err(bad("Invalid or duplicate teammate profile"));
            }
            let first = i.bots.is_empty();
            if first {
                i.routing.core = Some(id_out.clone());
            }
            let existing = i.bots.iter_mut().find(|b| b.id == id_out);
            if id.is_some() != existing.is_some() {
                return Err(bad("Unknown teammate ID"));
            }
            let base = existing
                .as_ref()
                .map(|b| serde_json::to_value(&b.profile.agent).unwrap().as_object().unwrap().clone());
            let mut row = serde_json::to_value(&p.agent)?.as_object().unwrap().clone();
            let mut given = row.clone();
            given.retain(|k, v| base.as_ref().and_then(|m| m.get(k)) != Some(v));
            if !given.is_empty() {
                ai::settle(&mut row, base.as_ref(), &given, ais).map_err(bad)?;
                p.agent = serde_json::from_value(Value::Object(row))?;
            }
            if let Some(b) = existing {
                if b.profile.agent != p.agent { b.generation = revision; }
                b.profile = p
            } else {
                fs::create_dir(self.path().join(&id_out))?;
                if let Some(text) = soul {
                    pages::first(&self.path().join(&id_out).join("soul.json"), text, by)?;
                }
                if let Some(state) = routines {
                    replace(&self.path().join(&id_out).join("routines.json"), None, state)?;
                }
                // A face file problem must never prevent creating a teammate.
                added = super::avatars::start(root, &id_out, &p.label, &p.name, &p.does, face,
                    i.bots.iter().map(|b| b.id.as_str())).ok();
                i.bots.push(Bot {
                    id: id_out.clone(),
                    profile: p,
                    origin: None,
                    from: None,
                    starts_off: !first,
                    generation: revision,
                });
            }
            match home {
                None => {}
                Some(None) => _ = i.routing.homes.remove(&id_out),
                Some(Some(b)) => _ = i.routing.homes.insert(id_out.clone(), key(&b)?.into()),
            }
            Ok(())
        });
        let face_saved = added.is_some();
        if let Some(face) = added {
            face.finish(result.is_ok()).map_err(|(_, e)| bad(e))?;
        }
        result?;
        Ok((id_out, face_saved))
    }
    fn file(&self, id: &str, page: Page) -> io::Result<PathBuf> {
        let i = self.current()?;
        if !i.bots.iter().any(|b| b.id == id) {
            return Err(bad("Unknown teammate ID"));
        }
        Ok(self.path().join(id).join(match page {
            Page::Soul => "soul.json".into(),
            Page::ChatPage => "chat-page.json".into(),
            Page::BoardSoul(s) => format!("boards/{}/soul.json", key(s)?),
        }))
    }
    pub fn get(&self, id: &str, page: Page) -> io::Result<Document> {
        let path = self.file(id, page)?;
        if path.try_exists()? { read(&path) } else { Ok(Document::default()) }
    }
    pub fn update(&self, id: &str, page: Page, revision: u64, text: String) -> io::Result<Document> {
        self.edit(id,page,revision,text,false)
    }
}
#[path="bot_pages.rs"]
mod pages;
pub use pages::*;
