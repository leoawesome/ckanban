//! Publish the whole generation with a single directory rename. Failed attempts
//! never become readable. No assignments, sign-ins or old files are written.
use super::*;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

const PRESETS: &str = "huddle-presets.json";
const NOTES: &str = "huddle-notes";
fn field<'a>(row: &'a Obj, k: &str) -> Option<&'a str> {
    row.get(k)?.as_str()
}
fn own<'a>(rows: &'a [Obj], ai: &str) -> Option<&'a Obj> {
    rows.iter().find(|r| presets::ai_of(r) == Some(ai))
}
fn agent(row: &Obj, provider: &str) -> io::Result<Agent> {
    let mut a = row.clone();
    a.entry("provider").or_insert_with(|| Value::from(provider));
    Ok(serde_json::from_value(Value::Object(a))?)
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
        rows: ai_rows::read_list_strict(&to.join(PRESETS))
            .map_err(bad)?
            .into_iter()
            .map(serde_json::from_value)
            .collect::<Result<_, _>>()?,
        ..Scope::default()
    };
    let mut names = std::collections::HashSet::new();
    let mut origins = std::collections::HashSet::new();
    for r in &scope.rows {
        let name = key(field(r, "name").unwrap_or(""))?;
        if !names.insert(name) {
            return Err(bad("Duplicate teammate name in one scope"));
        }
        if let Some(a) = presets::ai_of(r) {
            if !origins.insert(a) || field(r, "provider").is_some_and(|p| p != a) {
                return Err(bad("Conflicting teammate agents"));
            }
            if !global {
                scope.overrides.insert(a.into(), agent(r, a)?);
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
    let changed = || bad("Team changed during bot setup. Retry the upgrade");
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
    for (a, label) in [("codex", "Codex"), ("claude", "Claude")] {
        let empty = Obj::new();
        let r = own(&g.rows, a).unwrap_or(&empty);
        let mut name = field(r, "name").unwrap_or(a).to_owned();
        // Do not borrow the identity (or notes) of a custom namesake.
        if r.is_empty() {
            let mut n = 1;
            while layers::find(&g.rows, &name).is_some() || bots.iter().any(|b: &Bot| b.profile.name == name) {
                n += 1;
                name = format!("{a}-{n}");
            }
        }
        let profile = Profile {
            name,
            label: field(r, "label").unwrap_or(label).into(),
            does: field(r, "does").unwrap_or_default().into(),
            agent: agent(r, a)?,
        };
        let id = token()?;
        fs::create_dir(dir.join(&id))?;
        bots.push(Bot {
            id,
            origin: Some(a.into()),
            generation: 0,
            profile,
        });
    }
    Ok(bots)
}
fn import(dir: &Path, backup: &Path, slug: Option<&str>, g: &Scope, s: &Scope, bots: &[Bot]) -> io::Result<()> {
    for bot in bots {
        let a = bot.origin.as_deref().unwrap();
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
        // Without a board row, only inherit the exact unshadowed global identity.
        let row = local.or_else(|| own(&g.rows, a).filter(|r| layers::find(&s.rows, field(r, "name").unwrap()).is_none()));
        if let Some(name) = row.and_then(|r| field(r, "name")) {
            // A previous holder may still own this file. Never attach ambiguous
            // notes to the new holder, even when it now has aiOf.
            if slug.is_some() && layers::find(&g.rows, name).is_some_and(|r| presets::ai_of(r) != Some(a)) {
                continue;
            }
            if g.rows
                .iter()
                .chain(&s.rows)
                .any(|r| presets::ai_of(r) != Some(a) && presets::renamed_from(r).any(|(old, _)| old == name))
            {
                continue;
            }
            let file = backup.join(NOTES).join(format!("{name}.md"));
            if file.try_exists()? {
                save(
                    &home.join("memory.json"),
                    &Document {
                        revision: 1,
                        text: fs::read_to_string(file)?,
                    },
                )?;
            }
        }
    }
    Ok(())
}

impl Store {
    /// Call on a blocking worker after deletion recovery and the old team move.
    pub fn initialize(&self) -> io::Result<()> {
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
        let g = snapshot(root, &backup, true)?;
        save(&backup.join("scope.json"), &g)?;
        let profiles = root.join("profiles");
        let mut upgraded = !g.rows.is_empty() || !g.settings.is_empty();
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
                checkpoint(slug)?;
            }
        }
        checkpoint("backed up")?;
        let bots = if upgraded { seed(dir, &g)? } else { vec![] };
        import(dir, &backup, None, &g, &g, &bots)?;
        let boards = backup.join("profiles");
        if boards.try_exists()? {
            for entry in fs::read_dir(&boards)? {
                let e = entry?;
                let scope: Scope = read(&e.path().join("scope.json"))?;
                import(dir, &e.path(), e.file_name().to_str(), &g, &scope, &bots)?;
                checkpoint("imported")?;
            }
        }
        save(
            &dir.join("index.json"),
            &Index {
                routing: Default::default(),
                version: 1,
                revision: 1,
                enabled: true,
                upgraded,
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
