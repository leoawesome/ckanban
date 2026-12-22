//! The model a new Claude Code chat gets when nothing on the board picks one, by Claude Code's own rules (tried on
//! 2.1.354). A resumed chat keeps the model it started on unless one is named, so the board names this one.
//!
//! `ANTHROPIC_MODEL` counts first, from a settings file's `env` before the process's own environment. Then `model` in the
//! settings files: managed, local (the main checkout's before the folder's own), project (the folder's own only), user.
//! Left out: managed settings that come from a device profile or a server.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::install::{self, Dirs};

/// `--model` for "whatever Claude Code picks by itself"; it passes over the user's settings.
pub const DEFAULT: &str = "default";
const MODEL_ENV: &str = "ANTHROPIC_MODEL";
const MANAGED: &str = if cfg!(target_os = "macos") { "/Library/Application Support/ClaudeCode/managed-settings.json" } else { "/etc/claude-code/managed-settings.json" };

/// The folder of the main checkout `dir` belongs to, read from the files git keeps (no git needed): a worktree's
/// `.git` is a file naming its folder in the main one.
fn main_checkout(dir: &Path) -> Option<PathBuf> {
    let root = dir.ancestors().find(|d| d.join(".git").exists())?;
    let Ok(link) = std::fs::read_to_string(root.join(".git")) else { return Some(root.into()) };
    let git = root.join(link.strip_prefix("gitdir:")?.trim());
    let Ok(common) = std::fs::read_to_string(git.join("commondir")) else { return Some(root.into()) };
    let common = std::fs::canonicalize(git.join(common.trim())).ok()?;
    (common.file_name()? == ".git").then(|| common.parent().map(Path::to_path_buf))?
}

/// None: Claude Code picks by itself. `folder`: where the chat runs. `env`: the run's own environment, before the
/// board's process's. Blocking (a few small files).
pub fn configured(d: &Dirs, folder: Option<&Path>, env: &BTreeMap<String, String>) -> Option<String> {
    let mut files = vec![PathBuf::from(MANAGED)];
    if let Some(folder) = folder.filter(|f| f.is_absolute()) {
        let own = |dir: &Path, file: &str| dir.join(".claude").join(file);
        files.extend(main_checkout(folder).map(|m| own(&m, "settings.local.json")));
        files.push(own(folder, "settings.local.json"));
        files.push(own(folder, "settings.json"));
    }
    files.push(install::settings_file(d));
    let settings: Vec<Value> = files.iter().filter_map(|f| install::read_json(f)).collect();
    let first = |at: &str| settings.iter().find_map(|s| s.pointer(at)?.as_str().map(str::to_string));
    first(&format!("/env/{MODEL_ENV}"))
        .or_else(|| env.get(MODEL_ENV).cloned())
        .or_else(|| std::env::var(MODEL_ENV).ok())
        .filter(|m| !m.is_empty())
        .or_else(|| first("/model"))
        .filter(|m| !m.is_empty() && m != DEFAULT)
}

/// The model to name for a resumed chat with none picked. Blocking.
pub fn for_resume(folder: &Path, env: &BTreeMap<String, String>) -> String {
    let config_dir = env.get("CLAUDE_CONFIG_DIR").filter(|c| !c.is_empty()).map(PathBuf::from);
    configured(&Dirs { config_dir, ..Default::default() }, Some(folder), env).unwrap_or_else(|| DEFAULT.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, file: &str, text: &str) {
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::write(dir.join(".claude").join(file), text).unwrap();
    }

    #[test]
    fn settings_count_in_claude_codes_order() {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let (config, main, copy) = (root.join("config"), root.join("main"), root.join("copy"));
        for d in [&config, &main.join(".git/worktrees/copy"), &copy.join("sub")] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(main.join(".git/worktrees/copy/commondir"), "../..\n").unwrap();
        std::fs::write(copy.join(".git"), format!("gitdir: {}\n", main.join(".git/worktrees/copy").display())).unwrap();
        let mut env = BTreeMap::new();
        let of = |folder: &Path, env: &BTreeMap<String, String>| configured(&Dirs { config_dir: Some(config.clone()), ..Default::default() }, Some(folder), env);
        assert_eq!(of(&copy, &env), None);
        std::fs::write(config.join("settings.json"), r#"{"model":"user"}"#).unwrap();
        // Another checkout's project file, and one above the folder, don't count.
        write(&main, "settings.json", r#"{"model":"main-project"}"#);
        assert_eq!(of(&copy, &env).as_deref(), Some("user"));
        write(&copy, "settings.json", r#"{"model":"project"}"#);
        assert_eq!(of(&copy, &env).as_deref(), Some("project"));
        assert_eq!(of(&copy.join("sub"), &env).as_deref(), Some("user"));
        write(&copy, "settings.local.json", r#"{"model":"local"}"#);
        write(&main, "settings.local.json", r#"{"model":5}"#);
        assert_eq!(of(&copy, &env).as_deref(), Some("local"));
        write(&main, "settings.local.json", r#"{"model":"main-local"}"#);
        assert_eq!(of(&copy, &env).as_deref(), Some("main-local"));
        // The environment counts before every `model`, a settings file's own before the run's.
        env.insert(MODEL_ENV.into(), "from-env".into());
        assert_eq!(of(&copy, &env).as_deref(), Some("from-env"));
        std::fs::write(config.join("settings.json"), r#"{"env":{"ANTHROPIC_MODEL":"from-block"}}"#).unwrap();
        assert_eq!(of(&copy, &env).as_deref(), Some("from-block"));
        // An empty model or "default" means Claude Code's own pick, over a file that counts less.
        for own in [r#"{"model":""}"#, r#"{"model":"default"}"#] {
            std::fs::write(config.join("settings.json"), "{}").unwrap();
            write(&main, "settings.local.json", own);
            assert_eq!(of(&copy, &BTreeMap::new()), None);
        }
    }
}
