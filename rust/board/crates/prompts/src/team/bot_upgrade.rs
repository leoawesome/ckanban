//! Publish the whole generation with a single directory rename. Failed attempts
//! never become readable. No assignments, sign-ins or old files are written.
//!
//! Who gets a permanent ID: each AI's own teammate, and the person's own ones (`is_own`). Roles stay roles. Every board
//! ends with a default where it had one (`defaults`); a folder from before teammates (0.22) gets the teammate of the AI
//! its boards ran on, once somebody worked there. This happens once: a folder that has `bots-v1` is only checked.
use super::*;
use crate::provider::{CLAUDE, PROVIDER_IDS, choice::effort_names};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

const PRESETS: &str = "huddle-presets.json";
const NOTES: &str = "huddle-notes";
/// A file changed between its copy and the check: the one failure worth another try at the same start.
const CHANGED: io::ErrorKind = io::ErrorKind::ResourceBusy;
/// The waits between tries. The start's folder check (`git::start_jobs`) saves each old board once, 10 to 25 ms apart,
/// so a few hundred boards are through before the last try. Waiting holds no lock.
const WAITS_MS: [u64; 7] = [50, 100, 200, 400, 800, 1600, 3200];
fn field<'a>(row: &'a Obj, k: &str) -> Option<&'a str> {
    row.get(k)?.as_str()
}
fn own<'a>(rows: &'a [Obj], ai: &str) -> Option<&'a Obj> {
    rows.iter().find(|r| presets::ai_of(r) == Some(ai))
}
fn text(row: &Obj, k: &str) -> Option<String> {
    field(row, k).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}
fn agent(row: &Obj, provider: &str) -> Agent {
    Agent { provider: provider.into(), model: text(row, "model"), effort: text(row, "effort") }
}
fn note(s: String) {
    eprintln!("[team] {s}");
}
/// The rows of one teammates file. One bad row never stops the start: it is left out and named in the log.
fn rows_of(list: Vec<Value>, file: &Path) -> Vec<Obj> {
    let mut out: Vec<Obj> = Vec::new();
    let mut names = std::collections::HashSet::new();
    let mut origins = std::collections::HashSet::new();
    for (n, v) in list.into_iter().enumerate() {
        let skip = |why: &str| note(format!("{}: teammate {} left out: {why}", file.display(), n + 1));
        let Value::Object(mut r) = v else {
            skip("not a teammate");
            continue;
        };
        let name = field(&r, "name").unwrap_or("").to_owned();
        if key(&name).is_err() {
            skip("no usable name");
            continue;
        }
        if !names.insert(name.clone()) {
            skip(&format!("a second @{name}"));
            continue;
        }
        // Older versions read such a row as a teammate of the person's own too.
        if let Some(a) = presets::ai_of(&r)
            && (field(&r, "provider").is_some_and(|p| p != a) || !origins.insert(a))
        {
            note(format!("{}: @{name} isn't {a}'s own teammate", file.display()));
            r.shift_remove("aiOf");
        }
        out.push(r);
    }
    out
}
fn copy(src: &Path, to: &Path) -> io::Result<()> {
    if !src.symlink_metadata()?.is_file() {
        return Err(bad("Expected a regular team file"));
    }
    fs::copy(src, to)?;
    Ok(())
}
fn snapshot(src: &Path, to: &Path, global: bool) -> io::Result<Scope> {
    fs::create_dir_all(to)?;
    let settings = if global { "teammates.json" } else { "profile.json" };
    for file in [settings, PRESETS] {
        if src.join(file).try_exists()? {
            copy(&src.join(file), &to.join(file))?
        }
    }
    let mut scope = Scope {
        settings: ai_rows::read_object_strict(&to.join(settings)).map_err(bad)?.unwrap_or_default(),
        rows: rows_of(ai_rows::read_list_strict(&to.join(PRESETS)).map_err(bad)?, &src.join(PRESETS)),
        ..Scope::default()
    };
    if !global {
        for r in &scope.rows {
            if let Some(a) = presets::ai_of(r) {
                scope.overrides.insert(a.into(), agent(r, a));
            }
        }
    }
    if src.join(NOTES).try_exists()? {
        fs::create_dir(to.join(NOTES))?;
        for file in fs::read_dir(src.join(NOTES))? {
            let file = file?;
            if file.path().extension().is_some_and(|e| e == "md") {
                copy(&file.path(), &to.join(NOTES).join(file.file_name()))?;
            }
        }
    }
    Ok(scope)
}

// Confirm both membership and bytes. Stream the directory again, one board and
// one note at a time. Do not keep a machine-wide list or hold a team lock.
fn verify(src: &Path, to: &Path, global: bool) -> io::Result<()> {
    let changed = || io::Error::new(CHANGED, "Team changed during teammate setup. Retry the upgrade");
    let same = |a: PathBuf, b: PathBuf| -> io::Result<()> {
        if a.try_exists()? != b.try_exists()? || (a.try_exists()? && fs::read(a)? != fs::read(b)?) {
            return Err(changed());
        }
        Ok(())
    };
    for file in [if global { "teammates.json" } else { "profile.json" }, PRESETS] {
        same(src.join(file), to.join(file))?;
    }
    for (from, dest) in [(src, to), (to, src)] {
        if from.join(NOTES).try_exists()? {
            for entry in fs::read_dir(from.join(NOTES))? {
                let e = entry?;
                if e.path().extension().is_some_and(|s| s == "md") {
                    let other = dest.join(NOTES).join(e.file_name());
                    if !other.try_exists()? {
                        return Err(changed());
                    }
                    if from == src {
                        same(e.path(), other)?
                    }
                }
            }
        }
        if global && from.join("profiles").try_exists()? {
            for entry in fs::read_dir(from.join("profiles"))? {
                let e = entry?;
                if !e.file_type()?.is_dir() || !e.path().join("profile.json").try_exists()? {
                    continue;
                }
                let other = dest.join("profiles").join(e.file_name());
                if !other.join("profile.json").try_exists()? {
                    return Err(changed());
                }
                if from == src {
                    verify(&e.path(), &other, false)?
                }
            }
        }
    }
    Ok(())
}

fn seed(dir: &Path, g: &Scope) -> io::Result<Vec<Bot>> {
    let mut bots = Vec::new();
    for (a, label) in [("codex", "Codex"), ("claude", "Claude"), ("gemini", "Gemini"), ("grok", "Grok")] {
        let Some(r) = own(&g.rows, a) else { continue };
        let name = field(r, "name").unwrap_or(a).to_owned();
        let profile = Profile {
            name,
            label: field(r, "label").unwrap_or(label).into(),
            does: field(r, "does").unwrap_or_default().into(),
            agent: agent(r, a),
        };
        add(dir, &mut bots, profile, Some(a), None)?;
    }
    Ok(bots)
}
fn add(dir: &Path, bots: &mut Vec<Bot>, profile: Profile, origin: Option<&str>, from: Option<From>) -> io::Result<String> {
    let id = token()?;
    fs::create_dir(dir.join(&id))?;
    bots.push(Bot { id: id.clone(), origin: origin.map(str::to_owned), generation: 0, profile, from, starts_off: false });
    Ok(id)
}

/// A teammate the person made: own instructions, and nothing that says the board or its gallery made it. The rest are
/// roles, which older rows named after a gallery entry are too.
fn is_own(r: &Obj) -> bool {
    let name = field(r, "name").unwrap_or("");
    presets::ai_of(r).is_none()
        && presets::own_prompt(r).is_some()
        && !presets::is_builtin(name)
        && !presets::is_reserved(name)
        && presets::preset_name(name) == name
        && ["gallery", "addedBy", "twinOf"].iter().all(|k| text(r, k).is_none())
}
fn cut(s: &str, max: usize) -> String {
    s.chars().take(max).collect::<String>().trim_end().to_owned()
}
/// `name`, else with the board's name behind it, else with a number. At most 24 letters.
fn free_name(name: &str, slug: Option<&str>, taken: &[String]) -> String {
    let board = slug.map(|s| cut(&presets::preset_name(s), 11)).filter(|s| !s.is_empty());
    let name = match board {
        Some(b) if taken.iter().any(|t| t == name) => format!("{}-{}", cut(name, 23 - b.len()).trim_end_matches('-'), b.trim_end_matches('-')),
        _ => name.to_owned(),
    };
    super::super::gallery::free_name(&name, taken)
}
/// What a row saved without an AI ran on: Claude with a Claude model, else `default`, the AI of the default teammate.
/// A model or effort that AI doesn't have goes.
fn agent_of(r: &Obj, default: &str) -> Agent {
    if let Some(a) = field(r, "provider").and_then(ai_id) {
        return agent(r, a);
    }
    let claude = text(r, "model").is_some_and(|m| ai::is_claude_model(&m));
    let a = if claude { CLAUDE } else { default };
    let mut out = agent(r, a);
    out.model = out.model.filter(|_| claude || a != CLAUDE);
    out.effort = out.effort.filter(|e| effort_names(a).contains(&e.as_str()));
    out
}
/// The person's own teammates of one level, each with its instructions. `board`: the scope's board (None: all boards).
fn bring(dir: &Path, board: Option<&str>, g: &Scope, s: &Scope, bots: &mut Vec<Bot>) -> io::Result<()> {
    let board_rows: &[Obj] = if board.is_some() { &s.rows } else { &[] };
    let who = Who::new(layers::merge_layers(&[], &g.rows, board_rows), Some(&g.settings), board.map(|_| &s.settings));
    let default = who.default().and_then(|r| field(r, "provider")).and_then(ai_id).unwrap_or_else(|| ai_rows::board_ai(&s.settings));
    for r in &s.rows {
        let old = field(r, "name").unwrap_or("");
        if !is_own(r) {
            if presets::ai_of(r).is_none() {
                note(format!("@{old} ({}) stays a role", board.unwrap_or("all boards")));
            }
            continue;
        }
        let taken: Vec<String> = bots.iter().map(|b| b.profile.name.clone()).collect();
        let name = free_name(old, board, &taken);
        let mut label = cut(&text(r, "label").unwrap_or_else(|| presets::label_of(old)), presets::MAX_LABEL);
        if name != old && let Some(b) = board {
            let of = format!(" ({})", cut(&text(&s.settings, "name").unwrap_or_else(|| b.into()), 15));
            label = cut(&label, presets::MAX_LABEL - of.chars().count()) + &of;
        }
        let does = cut(&super::super::people::does(r), presets::MAX_DOES);
        let profile = Profile { name: name.clone(), label, does, agent: agent_of(r, default) };
        let id = add(dir, bots, profile, None, Some(From { board: board.map(str::to_owned), name: old.into() }))?;
        // The words the board itself gives an AI's own teammate are no instructions.
        if let Some(prompt) = presets::own_prompt(r).filter(|p| *p != presets::AI_PROMPT) {
            save(&dir.join(&id).join("soul.json"), &Document { revision: 1, text: prompt.into() })?;
        }
        note(format!("@{old} ({}) came along as @{name}", board.unwrap_or("all boards")));
    }
    Ok(())
}

/// Whether somebody worked on this board: a ticket, a schedule, a one-time job or an automation. Stops at the first.
fn has_work(board: &Path) -> io::Result<bool> {
    let any = |dir: &str, is: &dyn Fn(&Path) -> bool| -> io::Result<bool> {
        let list = match fs::read_dir(board.join(dir)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            r => r?,
        };
        for e in list {
            let e = e?;
            if !e.file_name().to_string_lossy().starts_with('.') && is(&e.path()) {
                return Ok(true);
            }
        }
        Ok(false)
    };
    if any("tickets", &|p| p.join("ticket.md").is_file())? {
        return Ok(true);
    }
    for dir in ["schedules", "jobs", "loops"] {
        if any(dir, &|p| p.extension().is_some_and(|e| e == "json"))? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn of_ai(bots: &[Bot], a: &str) -> Option<String> {
    bots.iter().find(|b| b.origin.as_deref() == Some(a)).map(|b| b.id.clone())
}
/// The permanent ID of who `name` was on a board (None: for all boards), and whether that is one of the person's own.
fn was(name: &str, board: Option<&str>, g: &Scope, b: &Scope, bots: &[Bot]) -> Option<(String, bool)> {
    let own_board = board.filter(|_| layers::find(&b.rows, name).is_some());
    let row = layers::find(if own_board.is_some() { &b.rows } else { &g.rows }, name)?;
    if let Some(a) = presets::ai_of(row) {
        return of_ai(bots, a).map(|id| (id, false));
    }
    let same = |f: &From| f.name == name && f.board.as_deref() == own_board;
    bots.iter().find(|x| x.from.as_ref().is_some_and(same)).map(|x| (x.id.clone(), true))
}

/// The defaults as permanent IDs, where the old names don't say it (`Store::default_id` follows an AI's own teammate).
/// - One of the person's own: its ID.
/// - A role, or a name nobody has any more: the board follows the default for all boards; when that is one too, the AI's
///   own teammate has it.
/// - A folder without any AI's own teammate, no default to follow and work on a board (0.22 and older): the teammates of
///   the AIs its boards are set to, with their model and effort.
fn defaults(dir: &Path, root: &Path, g: &mut Scope, slugs: &[String], bots: &mut Vec<Bot>) -> io::Result<assignment::Routing> {
    let mut routing = assignment::Routing::default();
    let scopes = dir.join("backup/profiles");
    let scope = |slug: &str| read::<Scope>(&scopes.join(slug).join("scope.json"));
    let shared = text(&g.settings, "coreAgent").or_else(|| text(&g.settings, "default"));
    let first_ai = |bots: &[Bot], a: Option<&str>| {
        a.into_iter().chain([CLAUDE]).find_map(|a| of_ai(bots, a)).or_else(|| bots.iter().find(|b| b.origin.is_some()).map(|b| b.id.clone()))
    };
    let mut follows = true;
    if let Some(n) = &shared {
        match was(n, None, g, g, bots) {
            Some((id, true)) => routing.core = Some(id),
            Some(_) => {}
            None => {
                let ran = layers::find(&g.rows, n).and_then(|r| field(r, "provider")).and_then(ai_id);
                routing.core = first_ai(bots, ran);
                follows = routing.core.is_some();
                note(format!("@{n} was the default for all boards and is no teammate now: {}", if follows { "the AI's own teammate has it" } else { "nobody has it" }));
            }
        }
    } else {
        follows = of_ai(bots, CLAUDE).is_some();
    }
    let own_key = if g.settings.contains_key("coreAgent") { "coreOverride" } else { "defaultTeammate" };
    // (board, its AI, it named a default that is gone)
    let mut without: Vec<(&String, &'static str, bool)> = Vec::new();
    for slug in slugs {
        let b = scope(slug)?;
        let ai = ai_rows::board_ai(&b.settings);
        let gone = match text(&b.settings, own_key) {
            None => {
                // The board's own version of the default for all boards was its default.
                if let Some(n) = shared.as_deref().filter(|n| layers::find(&b.rows, n).is_some())
                    && let Some((id, true)) = was(n, Some(slug), g, &b, bots)
                {
                    routing.boards.insert(slug.clone(), Some(id));
                    continue;
                }
                false
            }
            Some(n) => match was(&n, Some(slug), g, &b, bots) {
                Some((id, own)) => {
                    if own {
                        routing.boards.insert(slug.clone(), Some(id));
                    }
                    continue;
                }
                None => {
                    note(format!("{slug}: @{n} was its default and is no teammate now: new tickets go to the default for all boards"));
                    true
                }
            },
        };
        if gone && follows {
            routing.boards.insert(slug.clone(), None);
        } else if gone && let Some(id) = of_ai(bots, ai).or_else(|| first_ai(bots, None)) {
            routing.boards.insert(slug.clone(), Some(id));
        } else if !follows {
            without.push((slug, ai, gone));
        }
    }
    let mut worked = Vec::new();
    if !without.is_empty() && !bots.iter().any(|b| b.origin.is_some()) {
        for (slug, ai, _) in &without {
            if has_work(&root.join("profiles").join(slug))? {
                worked.push(*ai);
            }
        }
    }
    // Every name in use, also a role's: old work finds these by theirs.
    let mut taken: Vec<String> = bots.iter().map(|b| b.profile.name.clone()).chain(layers::names(&g.rows)).collect();
    let order = |a: &&str| PROVIDER_IDS.iter().position(|p| p == a).unwrap_or(usize::MAX);
    let Some(core) = ai_rows::most_common(&worked, order) else { return Ok(routing) };
    for slug in slugs {
        taken.extend(layers::names(&scope(slug)?.rows));
    }
    for ai in PROVIDER_IDS.into_iter().filter(|a| without.iter().any(|w| w.1 == *a)) {
        let used = without.iter().filter(|w| w.1 == ai).map(|w| Ok(ai_rows::settings_of(&scope(w.0)?.settings, ai))).collect::<io::Result<Vec<_>>>()?;
        let (model, effort) = ai_rows::most_common(&used, |s| usize::from(s.0.is_some()) + usize::from(s.1.is_some())).unwrap_or_default();
        let agent = Agent { provider: ai.into(), model, effort };
        let label = cut(&ai_rows::shown_name(root, ai), presets::MAX_LABEL);
        // The row 0.23 would have made, in the copy only: with it the boards' old tickets, which name nobody, are at
        // this teammate's desk.
        let name = free_name(ai, None, &taken);
        g.rows.push(ai_rows::ai_row(&name, ai, &label, &(agent.model.clone(), agent.effort.clone())));
        let profile = Profile { name, label, does: ai_rows::AI_DOES.into(), agent: agent.clone() };
        taken.push(profile.name.clone());
        note(format!("no board had a teammate yet: made @{} for the boards on {ai}", profile.name));
        add(dir, bots, profile, Some(ai), None)?;
        // Each board keeps its own model and effort for that AI.
        for slug in slugs {
            let mut b = scope(slug)?;
            let (model, effort) = ai_rows::settings_of(&b.settings, ai);
            let own = Agent { provider: ai.into(), model, effort };
            if own != agent {
                b.overrides.insert(ai.into(), own);
                save(&scopes.join(slug).join("scope.json"), &b)?;
            }
        }
    }
    save(&dir.join("backup/scope.json"), g)?;
    routing.core = of_ai(bots, core);
    for (slug, ai, gone) in without {
        if ai != core {
            routing.boards.insert(slug.clone(), of_ai(bots, ai));
        } else if gone {
            routing.boards.insert(slug.clone(), None);
        }
    }
    Ok(routing)
}
fn import(dir: &Path, slug: Option<&str>, s: &Scope, bots: &[Bot]) -> io::Result<()> {
    for bot in bots {
        let Some(a) = bot.origin.as_deref() else { continue };
        let local = own(&s.rows, a);
        let mut home = dir.join(&bot.id);
        if let Some(board) = slug {
            home = home.join("boards").join(board)
        }
        if let Some(prompt) = local.and_then(presets::own_prompt) {
            save(
                &home.join("soul.json"),
                &Document {
                    revision: 1,
                    text: prompt.into(),
                },
            )?;
        }
    }
    Ok(())
}

impl Store {
    /// Call on a blocking worker after deletion recovery and the old team move.
    pub fn initialize(&self) -> io::Result<()> {
        for ms in WAITS_MS {
            match self.stage(|_| Ok(())) {
                Err(e) if e.kind() == CHANGED => std::thread::sleep(std::time::Duration::from_millis(ms)),
                done => return done,
            }
        }
        self.stage(|_| Ok(()))
    }
    pub(super) fn stage(&self, mut checkpoint: impl FnMut(&str) -> io::Result<()>) -> io::Result<()> {
        if self.0.try_exists()? {
            self.index()?;
            self.scope(None)?;
            return Ok(());
        }
        let root = self.0.parent().unwrap();
        let stage = tempfile::Builder::new()
            .prefix(".bots-pending-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(root)?;
        let active = stage.path().join("active");
        fs::DirBuilder::new().mode(0o700).create(&active)?;
        let dir = &active;
        let backup = dir.join("backup");
        let mut g = snapshot(root, &backup, true)?;
        save(&backup.join("scope.json"), &g)?;
        let profiles = root.join("profiles");
        let mut upgraded = !g.rows.is_empty() || !g.settings.is_empty();
        let mut slugs: Vec<String> = Vec::new();
        if profiles.try_exists()? {
            for entry in fs::read_dir(&profiles)? {
                let e = entry?;
                if e.file_type()?.is_file() || !e.path().join("profile.json").try_exists()? {
                    continue;
                }
                if !e.file_type()?.is_dir() {
                    return Err(bad("Invalid board directory"));
                }
                let slug = e.file_name();
                let slug = key(slug.to_str().unwrap_or(""))?;
                let dest = backup.join("profiles").join(slug);
                let mut b = snapshot(&e.path(), &dest, false)?;
                for a in ["claude", "codex"] {
                    if own(&g.rows, a).is_none() && !b.overrides.contains_key(a) {
                        let (model, effort) = ai_rows::settings_of(&b.settings, a);
                        if model.is_some() || effort.is_some() {
                            b.overrides.insert(
                                a.into(),
                                Agent {
                                    provider: a.into(),
                                    model,
                                    effort,
                                },
                            );
                        }
                    }
                }
                save(&dest.join("scope.json"), &b)?;
                upgraded = true;
                slugs.push(slug.to_owned());
                checkpoint(slug)?;
            }
        }
        checkpoint("backed up")?;
        // The same names whatever order the disk lists the boards in.
        slugs.sort();
        let mut bots = if upgraded { seed(dir, &g)? } else { vec![] };
        bring(dir, None, &g, &g, &mut bots)?;
        for slug in &slugs {
            let b: Scope = read(&backup.join("profiles").join(slug).join("scope.json"))?;
            bring(dir, Some(slug), &g, &b, &mut bots)?;
        }
        let routing = defaults(dir, root, &mut g, &slugs, &mut bots)?;
        checkpoint("seeded")?;
        import(dir, None, &g, &bots)?;
        let boards = backup.join("profiles");
        if boards.try_exists()? {
            for entry in fs::read_dir(&boards)? {
                let e = entry?;
                let scope: Scope = read(&e.path().join("scope.json"))?;
                import(dir, e.file_name().to_str(), &scope, &bots)?;
                checkpoint("imported")?;
            }
        }
        save(
            &dir.join("index.json"),
            &Index {
                routing,
                version: 1,
                revision: 1,
                enabled: true,
                upgraded,
                gone: Vec::new(),
                bots,
            },
        )?;
        checkpoint("ready")?;
        verify(root, &backup, true)?;
        match fs::rename(stage.path(), &self.0) {
            Ok(()) => Ok(()),
            Err(_) if self.path().try_exists()? => self.index().map(|_| ()),
            Err(e) => Err(e),
        }
    }
}
