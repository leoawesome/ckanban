//! The limits of a chat guest (`RunSetup::guest`): a second AI brought into a ticket chat has the freedom of a normal run
//! on its AI (it changes files, runs commands, uses the internet, installs packages into home caches and tool folders),
//! but never saves to version history (commit, branch, tag, merge, rebase, reset, stash), pushes or uses GitHub's `gh`,
//! never changes other tickets or the board (`Fence`), never reaches the board's ports, and reads neither other tickets
//! nor chats (`Hidden`). Leo, 2026-12-16. Defence in layers, none of them a wall alone:
//!
//! 1. Every AI (`run_env`): git's settings from the environment point `core.hooksPath` at the board's
//!    `guest-hooks` folder, whose `reference-transaction` hook refuses any change to branches, tags, remote branches,
//!    the stash and HEAD (`git commit --no-verify` doesn't skip it; it runs for every ref update). The same settings
//!    turn off saved git passwords (`credential.helper`) and every remote transport (`protocol.allow=never`), and
//!    the environment gives git no way to ask for a password (`GIT_TERMINAL_PROMPT`, `GIT_ASKPASS`, `GIT_SSH_COMMAND`),
//!    `gh` no token and an empty settings folder, and the run none of the board's saved keys. What slips past:
//!    `git -c core.hooksPath=/dev/null ...`, `GIT_CONFIG_COUNT=0 git ...`, writing `.git` files by hand.
//! 2. Per AI, where the provider turns `RunSetup` into its rights. Three limits each: no writes where `Fence` says nor in
//!    any `.git`, the internet but never the board's ports, and neither other tickets nor chats to read (`hidden`).
//!    Codex: a permissions profile of its own (`codex::rpc::guest_profile`: its network proxy, which refuses this Mac's
//!    own addresses) and none of the user's tool servers; Claude: Claude Code's sandbox for commands (`claude_settings`:
//!    its proxy with every domain but the loopback names, `LOOPBACK`) and its file tools kept to the folder
//!    (`acceptEdits`: a change elsewhere asks, and the board says no), with `--disallowedTools` (`claude_denied`);
//!    Gemini and Grok: the board's own wall around the whole agent (`super::wall`: the board's ports closed), with the
//!    agents' permission answers in front (`refused_command`, its edit tools only in the folder).
//! 3. The daemon refuses a request from a guest's process that doesn't carry its pass (`guard::from_guest`), so a guest's
//!    shell can't act as the user on the board, nor read it as the user does; the `ckanban` command refuses a guest too.
//! 4. The guest run itself checks HEAD and the refs after its turn (not here).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::RunSetup;

/// The folder (in the board's data folder) git's `core.hooksPath` names for a guest's commands.
pub const HOOKS_DIR: &str = "guest-hooks";
/// The empty folder `gh` gets as its settings folder (so it finds no saved sign-in).
const GH_EMPTY: &str = "gh-empty";
/// What a guest hears when it tries to save to version history.
pub const NO_SAVING: &str = "A chat guest can't save to version history; the ticket's own AI does that.";
const NO_GIT_SETTINGS: &str = "A chat guest can't change git's settings to get around its limits.";
const NO_GH: &str = "A chat guest can't use GitHub's gh tool; the ticket's own AI does that.";
const NO_BOARD: &str = "A chat guest can't use the ckanban command; it reads its ticket with the board tools.";

/// The `reference-transaction` hook: in state `prepared`, any update of a branch, tag, remote branch, the stash or
/// HEAD makes git abort the whole change before anything is written.
pub fn hook_script() -> String {
    format!(
        r#"#!/bin/sh
# ckanban: a chat guest may change files but never saves to version history.
[ "$1" = prepared ] || exit 0
while read -r old new ref; do
  case "$ref" in
    refs/heads/*|refs/tags/*|refs/remotes/*|refs/stash|HEAD)
      echo "{NO_SAVING}" >&2
      exit 1
      ;;
  esac
done
exit 0
"#
    )
}

/// Writes the hook (executable) and the empty `gh` folder into `<root>/guest-hooks` once; later calls only check them.
/// Returns the hooks folder.
pub fn ensure_hooks(root: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let dir = root.join(HOOKS_DIR);
    std::fs::create_dir_all(dir.join(GH_EMPTY))?;
    let hook = dir.join("reference-transaction");
    let want = hook_script();
    let same = std::fs::read_to_string(&hook).is_ok_and(|h| h == want);
    let exec = std::fs::metadata(&hook).is_ok_and(|m| m.permissions().mode() & 0o111 == 0o111);
    if !same || !exec {
        let tmp = dir.join(format!(".reference-transaction.{}", std::process::id()));
        std::fs::write(&tmp, want)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&tmp, &hook)?;
    }
    Ok(dir)
}

/// The environment of a guest's run (layer 1), with the hook written into `<root>/guest-hooks`.
pub fn guard_env(root: &Path) -> BTreeMap<String, String> {
    let dir = match ensure_hooks(root) {
        Ok(d) => d,
        Err(e) => {
            // The settings below still turn off pushing and saved passwords; only the hook layer is missing.
            eprintln!("[guest] can't write the guest git hook in {}: {e}", root.display());
            root.join(HOOKS_DIR)
        }
    };
    let s = |v: &str| v.to_string();
    let config = [("core.hooksPath", dir.to_string_lossy().into_owned()), ("credential.helper", s("")), ("protocol.allow", s("never"))];
    let mut env = BTreeMap::new();
    env.insert(s("GIT_CONFIG_COUNT"), config.len().to_string());
    for (i, (k, v)) in config.into_iter().enumerate() {
        env.insert(format!("GIT_CONFIG_KEY_{i}"), s(k));
        env.insert(format!("GIT_CONFIG_VALUE_{i}"), v);
    }
    env.insert(s("GIT_TERMINAL_PROMPT"), s("0"));
    env.insert(s("GIT_ASKPASS"), s("/usr/bin/false"));
    env.insert(s("SSH_ASKPASS"), s("/usr/bin/false"));
    env.insert(s("GIT_SSH_COMMAND"), s("false"));
    // No ssh keys through the user's agent: with the internet on, they would push past the git guard.
    env.insert(s("SSH_AUTH_SOCK"), String::new());
    env.insert(s("GH_TOKEN"), String::new());
    env.insert(s("GITHUB_TOKEN"), String::new());
    env.insert(s("GH_ENTERPRISE_TOKEN"), String::new());
    env.insert(s("GH_CONFIG_DIR"), dir.join(GH_EMPTY).to_string_lossy().into_owned());
    env
}

/// What a run adds to its environment (`RunSetup::env`): for a guest, none of the board's saved keys (only the
/// board's own `CKANBAN_*` settings and the folders it picked) plus the git guard; for any other run `env` as given.
pub fn run_env(s: &RunSetup) -> BTreeMap<String, String> {
    run_env_in(s, &ckanban_core::DataDir::from_env().root)
}

/// `run_env` with the board's data folder given.
pub fn run_env_in(s: &RunSetup, root: &Path) -> BTreeMap<String, String> {
    if !s.guest {
        return s.env.clone();
    }
    let keep = |k: &str| k.starts_with("CKANBAN_") || ["PATH", "TMPDIR", "CLAUDE_CONFIG_DIR"].contains(&k);
    let mut env: BTreeMap<String, String> = s.env.iter().filter(|(k, _)| keep(k)).map(|(k, v)| (k.clone(), v.clone())).collect();
    env.extend(guard_env(root));
    env
}

/// The names of this Mac's own addresses Claude Code's sandbox proxy refuses for a guest, so its commands reach the
/// internet but never the board's ports (which listen on 127.0.0.1 only). The proxy compares addresses, not spellings:
/// `127.1`, `2130706433`, `0x7f000001` and `[::ffff:7f00:1]` are refused too (tried on Claude Code 2.1.346), and a name
/// that resolves to one of them it refuses by itself. Its sandbox lets a command connect only to the proxy.
pub const LOOPBACK: &[&str] = &["localhost", "127.0.0.1", "0.0.0.0", "::1", "::ffff:127.0.0.1"];

/// Where a guest may not write although it may write outside its folder (home caches, tool folders, temp folders):
/// other tickets' copies of the folder, the project's own folder when the guest's ticket works in a copy (and other
/// boards' projects), the board's data folder and program, and the settings that would run a guest's program later
/// outside its limits (git's own settings, which the board's git reads; the AIs' settings, which every later run reads;
/// login jobs). Every `.git` is closed besides, by each AI's own rule. Never the run's folder or one around it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Fence {
    /// Closed, none of them the run's folder or around it. The other copies of the folder next to the guest's own are
    /// listed one by one, as they are at the turn's start (for Claude Code's sandbox, where a closed folder can't be
    /// opened again inside).
    pub deny: Vec<PathBuf>,
    /// The copies folders around the run's folder, closed whole: a sandbox that opens the run's folder again inside a
    /// closed one (the wall, Codex) closes them so, also a copy made after the turn started.
    pub around: Vec<PathBuf>,
}

/// `Fence` of a guest's run. Blocking: reads each board's `profile.json` (a few) and lists the copies of the folder
/// next to the guest's own (one folder per ticket that has a copy: it grows with the board, but the board trims old
/// copies, and this runs once per guest turn, as `hidden` does).
pub fn fence(s: &RunSetup) -> Fence {
    fence_in(s, &ckanban_core::DataDir::from_env().root, &ckanban_core::home::home_dir(), &ckanban_core::claude_accounts::home_config_dir())
}

fn fence_in(s: &RunSetup, root: &Path, home: &Path, claude: &Path) -> Fence {
    let cwd = super::wall::real(&s.cwd);
    let mut deny = vec![root.to_path_buf()];
    deny.extend(std::env::current_exe().ok());
    let boards = std::fs::read_dir(root.join("profiles")).into_iter().flatten().flatten();
    for b in boards {
        let Some(project) = std::fs::read(b.path().join("profile.json")).ok().and_then(|t| serde_json::from_slice::<Value>(&t).ok()).and_then(|v| v.get("path")?.as_str().map(PathBuf::from)) else {
            continue;
        };
        let project = super::wall::real(&project);
        deny.push(project.clone());
        // Copies of the folder: `<project's parent>/.ckanban-worktrees/<board>/<ticket>` (`git::repo::worktree_dir`).
        if let Some(parent) = project.parent() {
            deny.push(parent.join(".ckanban-worktrees"));
        }
    }
    // What runs a program later outside the guest's limits: git's own settings (the board's git reads them), shell
    // start-up files (every later command), login jobs, ssh's settings, and the AIs' own folders and settings (every
    // later run reads its hooks, tool servers and plugins there; a guest's own AI writes there itself, outside its
    // sandbox, or as the wall's `Own` allows). Tool folders stay open (Leo: installs go there).
    deny.extend([".gitconfig", ".config/git", "Library/LaunchAgents", ".ssh", ".netrc", ".git-credentials", ".config/gh"].map(|p| home.join(p)));
    deny.extend([".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout", ".bashrc", ".bash_profile", ".bash_login", ".profile"].map(|p| home.join(p)));
    deny.extend([".claude", ".claude.json", ".codex", ".gemini", ".grok", ".cargo/config.toml", ".cargo/config", ".npmrc", ".bunfig.toml"].map(|p| home.join(p)));
    deny.push(claude.to_path_buf());
    // The run's folder or one around it is never closed (its own project when it works there, the data folder for a
    // run in it). The copies around the guest's own copy are closed one by one instead, a level at a time.
    let mut out = Vec::new();
    let mut around = Vec::new();
    for d in deny {
        let real = super::wall::real(&d);
        if !cwd.starts_with(&real) {
            out.push(d);
            continue;
        }
        if real.file_name().is_none_or(|n| n != ".ckanban-worktrees") {
            continue;
        }
        around.push(real.clone());
        // `<board>`, then `<ticket>`: what is inside the guest's own copy is its own.
        let mut at = real;
        for _ in 0..2 {
            let Some(next) = cwd.strip_prefix(&at).ok().and_then(|rest| rest.components().next()).map(|c| at.join(c)) else { break };
            out.extend(std::fs::read_dir(&at).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| *p != next));
            at = next;
        }
    }
    out.sort();
    out.dedup();
    around.sort();
    around.dedup();
    Fence { deny: out, around }
}

/// Claude's `--disallowedTools` rules for a guest (layer 2): git commands that save, push or move branches, git's
/// own setting and folder switches (`git -c core.hooksPath=/dev/null` would skip the hook) and `gh`. Prefix rules
/// are one layer, not a wall: `sh -c "git commit"`, a script file or an alias gets past them, which the hook and the
/// guest run's after-turn check are there for.
pub fn claude_denied() -> Vec<String> {
    [
        "git commit", "git push", "git merge", "git rebase", "git reset", "git checkout -b", "git checkout -B", "git checkout --orphan",
        "git switch -c", "git switch -C", "git switch --create", "git switch --force-create", "git switch --orphan", "git branch", "git tag",
        "git stash", "git cherry-pick", "git am", "git update-ref", "git revert", "git pull", "git symbolic-ref", "git worktree",
        "git filter-branch", "git replace", "git notes", "git -c", "git -C", "git --git-dir", "git --work-tree", "git --config-env", "gh", "ckanban", "ckanban-rs", "launchctl",
    ]
    .iter()
    .map(|c| format!("Bash({c}:*)"))
    .collect()
}

/// The `--settings` of a Claude guest, on top of `more`: Claude Code's sandbox for its commands (the system's own), with
/// no way to ask for a command outside it. Commands write anywhere but `fence` and every `.git` (also a ticket copy's
/// history in the project, `history_paths`), and reach the internet through Claude Code's proxy, which refuses
/// `LOOPBACK`: the sandbox lets a command connect only to that proxy, also one that detached itself, so the board's
/// ports stay closed (and a connection the proxy makes comes from the guest's own run, which `guard::from_guest`
/// refuses without its pass). Where Claude Code has no sandbox it runs without one, and the other layers hold.
///
/// What it may not read (`hidden`) is closed to its commands by the sandbox; its file tools read only the run's folder
/// and its own ticket's (`blockFileToolReadsOutsideWorkingDirectories`; an older Claude Code asks, and the board says no).
pub fn claude_settings(more: Option<Map<String, Value>>, folder: &Path, hidden: &Hidden, fence: &Fence, own: Option<&Path>) -> Map<String, Value> {
    let all = |l: &[PathBuf]| l.iter().flat_map(|p| spellings(p)).collect::<Vec<_>>();
    let mut deny_write = history_paths(folder);
    deny_write.push("/**/.git".into());
    deny_write.extend(all(&fence.deny));
    let mut s = more.unwrap_or_default();
    s.insert("sandbox".into(), json!({
        "enabled": true, "autoAllowBashIfSandboxed": true, "allowUnsandboxedCommands": false,
        "network": { "allowedDomains": ["*"], "deniedDomains": LOOPBACK },
        "filesystem": { "allowWrite": ["/"], "denyWrite": deny_write, "denyRead": all(&hidden.deny), "allowRead": all(&hidden.allow) },
    }));
    s.insert("permissions".into(), json!({ "blockFileToolReadsOutsideWorkingDirectories": true, "blockReadsExemptPaths": own.map(spellings).unwrap_or_default() }));
    s
}

/// Where the version history of `folder` is kept, as rules of Claude Code's sandbox: every `.git` in it, and for a
/// ticket copy or a folder inside a repository also the `.git` (and what it points to) outside. Reads two small files.
fn history_paths(folder: &Path) -> Vec<String> {
    let folder = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    let mut out = vec![folder.join(".git"), folder.join("**/.git"), folder.join("**/.git/**")];
    if let Some(git) = folder.ancestors().map(|d| d.join(".git")).find(|g| g.exists()) {
        out.push(git.clone());
        let pointed = |file: &Path, from: &Path, prefix: &str| {
            let text = std::fs::read_to_string(file).ok()?;
            std::fs::canonicalize(from.join(text.trim().strip_prefix(prefix)?.trim())).ok()
        };
        let own = if git.is_file() { pointed(&git, git.parent().unwrap_or(&folder), "gitdir:") } else { Some(git) };
        if let Some(own) = own {
            out.extend(pointed(&own.join("commondir"), &own, ""));
            out.push(own);
        }
    }
    let mut list: Vec<String> = out.into_iter().map(|p| p.to_string_lossy().into_owned()).collect();
    list.dedup();
    list
}

/// The tools a Claude guest uses without an ask. Its file tools are left out: they change and read the run's folder by
/// themselves, and anything else is refused (`claude_settings`), but for its own ticket's folder (`own`).
pub fn claude_allowed(own: Option<&Path>) -> Vec<String> {
    let mut a = ["Bash", "WebFetch", "WebSearch", "Skill", "mcp__ckanban"].map(str::to_string).to_vec();
    a.extend(own.map(|d| format!("Read(/{}/**)", d.display())));
    a
}

/// What a guest may not read: the board's data (every ticket, chat, log and saved key), the AIs' own conversations, where
/// the other tickets' chats are too, and the temp folders of other runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Hidden {
    pub deny: Vec<PathBuf>,
    /// Inside those, what it may: its own ticket's folder, the git hook and the run's folder.
    pub allow: Vec<PathBuf>,
}

/// Where the AIs keep conversations and what they took from them, in the home folder.
const CHATS: &[(&str, &[&str])] = &[
    (".claude", CLAUDE_CHATS),
    (".codex", &["sessions", "archived_sessions", "history.jsonl", "session_index.jsonl", "memories", "log"]),
    (".grok", &["agent-host", "sessions", "memtrace", "memory-v2", "ai-tracking", "logs", "worktrees.db"]),
    (".gemini/antigravity-cli", &["annotations", "brain", "conversations", "implicit", "log", "cache", "conversation_summaries.db", "conversation_summaries.db-wal", "conversation_summaries.db-shm", "jetbox_summaries_proto.pb"]),
    (".gemini", &["antigravity", "antigravity-ide", "antigravity-backup", "logs"]),
];
const CLAUDE_CHATS: &[&str] = &["projects", "history.jsonl", "file-history", "todos", "tasks", "plans", "sessions", "transcripts", "paste-cache"];

/// The folder of the ticket a guest was asked in, from its Ask pass (`<board>/<ticket>/<secret>`).
pub fn own_ticket(s: &RunSetup, root: &Path) -> Option<PathBuf> {
    let mut parts = s.identity.ask.as_deref()?.split('/');
    let (slug, id) = (parts.next()?, parts.next()?);
    let plain = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    (plain(slug) && plain(id)).then(|| root.join("profiles").join(slug).join("tickets").join(id))
}

/// `Hidden` for a guest's run. Blocking: one folder listing (`~/.codex`, small).
pub fn hidden(s: &RunSetup) -> Hidden {
    hidden_in(s, &ckanban_core::DataDir::from_env().root, &ckanban_core::home::home_dir(), &ckanban_core::claude_accounts::home_config_dir())
}

fn hidden_in(s: &RunSetup, root: &Path, home: &Path, claude: &Path) -> Hidden {
    // The temp folders of other runs too: a guest has none of its own there.
    let mut deny = vec![root.to_path_buf(), crate::runs::run_temp::root()];
    // Keys that publish without git (ssh, saved passwords, GitHub's sign-in): with the internet on, they would push.
    deny.extend([".ssh", ".netrc", ".git-credentials", ".config/gh"].map(|p| home.join(p)));
    deny.extend(CHATS.iter().flat_map(|(dir, names)| names.iter().map(move |n| home.join(dir).join(n))));
    if claude != home.join(".claude") {
        deny.extend(CLAUDE_CHATS.iter().map(|n| claude.join(n)));
    }
    // Codex's databases carry a version in their name (`thread_history_1.sqlite`).
    let codex = std::fs::read_dir(home.join(".codex")).into_iter().flatten().flatten();
    deny.extend(codex.filter(|e| e.file_name().to_string_lossy().contains(".sqlite")).map(|e| e.path()));
    let mut allow = vec![root.join(HOOKS_DIR)];
    allow.extend(own_ticket(s, root));
    if deny.iter().any(|d| s.cwd.starts_with(d)) {
        allow.push(s.cwd.clone());
    }
    Hidden { deny, allow }
}

/// A path as it is written and as the system sees it (links followed), once when they are the same.
pub fn spellings(p: &Path) -> Vec<String> {
    let mut v = vec![p.to_string_lossy().into_owned(), super::wall::real(p).to_string_lossy().into_owned()];
    v.dedup();
    v
}

/// A shell command line's simple commands, each as its words (quotes taken off), split at `;`, `&`, `|`, newlines and
/// parentheses. Text in `$(...)` and backticks is checked again on its own by `refused_command`.
fn simple_commands(line: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    let mut cmd: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    let end_word = |word: &mut String, quoted: &mut bool, cmd: &mut Vec<String>| {
        if !word.is_empty() || *quoted {
            cmd.push(std::mem::take(word));
        }
        *quoted = false;
    };
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some('\''), '\'') => quote = None,
            (Some('\''), _) => word.push(c),
            (Some('"'), '"') => quote = None,
            (Some('"'), '\\') => {
                if let Some(n) = chars.next() {
                    word.push(n);
                }
            }
            (Some(_), _) => word.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                quoted = true;
            }
            (None, '\\') => {
                if let Some(n) = chars.next()
                    && n != '\n'
                {
                    word.push(n);
                }
            }
            (None, ' ' | '\t') => end_word(&mut word, &mut quoted, &mut cmd),
            (None, ';' | '&' | '|' | '\n' | '(' | ')' | '`') => {
                end_word(&mut word, &mut quoted, &mut cmd);
                if !cmd.is_empty() {
                    out.push(std::mem::take(&mut cmd));
                }
            }
            (None, _) => word.push(c),
        }
    }
    end_word(&mut word, &mut quoted, &mut cmd);
    if !cmd.is_empty() {
        out.push(cmd);
    }
    out
}

/// A `NAME=value` word before a command.
fn assignment(w: &str) -> bool {
    w.split_once('=').is_some_and(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !k.starts_with(|c: char| c.is_ascii_digit()))
}

/// Commands that run the rest of their words as another command.
const WRAPPERS: &[&str] = &["sudo", "env", "command", "exec", "nohup", "time", "nice", "timeout", "xargs", "builtin", "then", "do", "else", "if", "while", "until", "!", "{", "}"];

/// Why a guest may not run this shell command line (layer 2 for the ACP agents): None when it may. Looks at every
/// simple command, through `sh -c`, `eval`, `$(...)`, `env`, `sudo` and the like. It refuses git commands that save,
/// push or move branches, git setting switches that would skip the hook (`-c core.hooksPath`, `GIT_CONFIG_*`), `gh`
/// and the board's own command. A command it can't see into (a script file, an alias) gets past it.
pub fn refused_command(line: &str) -> Option<&'static str> {
    refused_in(line, 0)
}

fn refused_in(line: &str, depth: usize) -> Option<&'static str> {
    if depth > 4 {
        return None;
    }
    // Whatever runs inside `$(...)` or backticks, also within double quotes.
    for (i, _) in line.match_indices("$(").chain(line.match_indices('`')) {
        let inner = &line[i + if line[i..].starts_with('`') { 1 } else { 2 }..];
        if let Some(r) = refused_in(inner, depth + 1) {
            return Some(r);
        }
    }
    for words in simple_commands(line) {
        if let Some(r) = refused_words(&words, depth) {
            return Some(r);
        }
    }
    None
}

fn refused_words(words: &[String], depth: usize) -> Option<&'static str> {
    // git's settings from the environment are the hook layer: no command may change them.
    if words.iter().any(|w| w.to_ascii_uppercase().starts_with("GIT_CONFIG")) {
        return Some(NO_GIT_SETTINGS);
    }
    let mut i = 0;
    while i < words.len() {
        let w = words[i].as_str();
        if assignment(w) || WRAPPERS.contains(&w) || (i > 0 && w.starts_with('-')) || (i > 0 && WRAPPERS.contains(&words[i - 1].as_str()) && w.chars().all(|c| c.is_ascii_digit() || c == '.' || c == 's')) {
            i += 1;
            continue;
        }
        break;
    }
    let rest = &words[i.min(words.len())..];
    let (prog, args) = rest.split_first()?;
    let name = prog.rsplit('/').next().unwrap_or(prog);
    match name {
        "sh" | "bash" | "zsh" | "dash" | "ksh" => {
            // `sh -c 'text'`, `bash -lc 'text'`: the text is a command line of its own.
            let at = args.iter().position(|a| a.starts_with('-') && !a.starts_with("--") && a.contains('c'))?;
            args.get(at + 1).and_then(|t| refused_in(t, depth + 1))
        }
        "eval" => refused_in(&args.join(" "), depth + 1),
        "git" => refused_git(args),
        "gh" => Some(NO_GH),
        "ckanban" | "ckanban-rs" | "launchctl" => Some(NO_BOARD),
        _ => None,
    }
}

/// The git global options that take a value as the next word.
const GIT_VALUE_OPTS: &[&str] = &["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--list-cmds"];

fn refused_git(args: &[String]) -> Option<&'static str> {
    if args.iter().any(|a| a.to_ascii_lowercase().contains("hookspath")) {
        return Some(NO_GIT_SETTINGS);
    }
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-c" || a == "--config-env" {
            // A setting just for this command: only the hook's is refused (checked above); colours and the like pass.
            i += 2;
        } else if GIT_VALUE_OPTS.contains(&a) {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            break;
        }
    }
    let (sub, rest) = args.get(i..)?.split_first()?;
    let has = |flags: &[&str]| rest.iter().any(|a| flags.contains(&a.as_str()) || flags.iter().any(|f| f.starts_with("--") && a.starts_with(&format!("{f}="))));
    let only = |reads: &[&str]| rest.iter().all(|a| reads.contains(&a.as_str()));
    let saves = match sub.as_str() {
        "commit" | "push" | "merge" | "rebase" | "reset" | "cherry-pick" | "am" | "update-ref" | "revert" | "pull" | "symbolic-ref" | "worktree" | "filter-branch" | "replace" | "notes" => true,
        "checkout" => has(&["-b", "-B", "--orphan"]),
        "switch" => has(&["-c", "-C", "--create", "--force-create", "--orphan"]),
        // Listing is fine; anything else makes, moves or deletes one.
        "branch" => !only(&["--show-current", "-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--no-color", "--color"]),
        "tag" => !only(&["-l", "--list", "-n"]),
        "stash" => !matches!(rest.first().map(String::as_str), Some("list" | "show")),
        _ => false,
    };
    saves.then_some(NO_SAVING)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_commands_that_save_are_refused_and_reads_pass() {
        for c in [
            "git commit -m x",
            "git commit --no-verify -am x",
            "git push origin HEAD",
            "git -c core.hooksPath=/dev/null commit -m x",
            "git -c core.hookspath=/dev/null status",
            "GIT_CONFIG_COUNT=0 git commit -m x",
            "env GIT_CONFIG_COUNT=0 git status",
            "cd sub && git commit -m x",
            "bun test; git push",
            "sh -c 'git commit -m x'",
            "bash -lc \"git tag v1\"",
            "echo \"$(git commit -m x)\"",
            "/usr/bin/git -C /w commit -m x",
            "git --git-dir=/w/.git branch x",
            "git branch x",
            "git branch -D main",
            "git tag v1",
            "git stash",
            "git stash push -m x",
            "git checkout -b x",
            "git switch -c x",
            "git rebase main",
            "git reset --hard",
            "git merge x",
            "git cherry-pick abc",
            "git am p.patch",
            "git update-ref refs/heads/x HEAD",
            "sudo git push",
            "eval git commit",
            "unset GIT_CONFIG_COUNT",
            "gh pr create",
            "/opt/homebrew/bin/gh auth token",
            "ckanban ticket create x",
            "/x/rust/target/release/ckanban-rs restart",
        ] {
            assert!(refused_command(c).is_some(), "should refuse: {c}");
        }
        for c in [
            "git status",
            "git diff",
            "git diff --stat HEAD~1",
            "git log --oneline -5",
            "git -c color.ui=never diff",
            "git --no-pager log",
            "git show HEAD",
            "git branch",
            "git branch --show-current",
            "git tag -l",
            "git stash list",
            "git checkout -- file.txt",
            "git add -A",
            "bun test",
            "cargo test -p x",
            "ls -la && cat README.md | grep commit",
            "echo 'git commit is how you save'",
            "curl -sSL https://example.com",
            "curl -X GET https://x",
            "wget https://x",
            "npm run build",
        ] {
            assert_eq!(refused_command(c), None, "should allow: {c}");
        }
        assert_eq!(refused_command("git commit -m x"), Some(NO_SAVING));
        assert_eq!(refused_command("gh repo view"), Some(NO_GH));
    }

    /// Leo, 2026-12-16: a guest has the internet and installs packages like any run; only saving, publishing to
    /// version history and other tickets stay closed.
    #[test]
    fn a_guest_may_use_the_internet_and_write_caches() {
        for c in ["curl -X POST https://x", "curl -d @a https://x", "curl -sSF f=@a https://x", "wget --post-file=a https://x", "npm install left-pad", "pip install requests"] {
            assert_eq!(refused_command(c), None, "should allow: {c}");
        }
        let s = claude_settings(None, Path::new("/w"), &Hidden::default(), &Fence::default(), None);
        let net = &s["sandbox"]["network"];
        assert_eq!(net["allowedDomains"], json!(["*"]), "{s:?}");
        let denied = net["deniedDomains"].as_array().unwrap();
        for h in ["localhost", "127.0.0.1", "0.0.0.0", "::1"] {
            assert!(denied.contains(&json!(h)), "{h}: the board's ports stay closed");
        }
        let fs = &s["sandbox"]["filesystem"];
        assert_eq!(fs["allowWrite"], json!(["/"]), "home caches, tool folders");
        assert!(fs["denyWrite"].as_array().unwrap().contains(&json!("/**/.git")), "no version history anywhere");
    }

    /// Other tickets' copies, the project when the guest works in a copy, the board and what runs later outside.
    #[test]
    fn a_guest_never_writes_other_tickets_or_the_board() {
        let dir = tempfile::tempdir().unwrap();
        let d = std::fs::canonicalize(dir.path()).unwrap();
        let (root, home, code) = (d.join("data"), d.join("home"), d.join("code"));
        let copies = code.join(".ckanban-worktrees");
        for f in ["b/t_1/sub", "b/t_2", "b/t_3", "other/t_9"] {
            std::fs::create_dir_all(copies.join(f)).unwrap();
        }
        for (b, path) in [("b", code.join("proj")), ("other", code.join("proj2"))] {
            std::fs::create_dir_all(root.join("profiles").join(b)).unwrap();
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(root.join("profiles").join(b).join("profile.json"), json!({ "path": path }).to_string()).unwrap();
        }
        let in_copy = RunSetup { guest: true, cwd: copies.join("b/t_1"), ..Default::default() };
        let f = fence_in(&in_copy, &root, &home, &home.join(".claude"));
        for p in [root.clone(), code.join("proj"), code.join("proj2"), copies.join("b/t_2"), copies.join("b/t_3"), copies.join("other"), home.join(".gitconfig"), home.join(".config/git"), home.join("Library/LaunchAgents"), home.join(".claude"), home.join(".codex")] {
            assert!(f.deny.contains(&p), "{}: {:?}", p.display(), f.deny);
        }
        for p in [copies.clone(), copies.join("b"), copies.join("b/t_1"), copies.join("b/t_1/sub"), home.clone()] {
            assert!(!f.deny.contains(&p), "{} is the guest's own or around it", p.display());
        }
        assert_eq!(f.around, vec![copies.clone()], "closed whole where the sandbox opens the guest's own copy again");
        for p in [".zshrc", ".ssh", ".claude", ".claude.json", ".codex", ".cargo/config.toml"] {
            assert!(f.deny.contains(&home.join(p)), "{p}: runs later outside the guest's limits");
        }
        assert!(!f.deny.contains(&home.join(".cargo")) && !f.deny.contains(&home.join(".npm")), "tool folders and caches stay open");
        // A ticket that works in its project's folder: the project is its own, every copy is closed.
        let in_place = RunSetup { guest: true, cwd: code.join("proj"), ..Default::default() };
        let f = fence_in(&in_place, &root, &home, &home.join(".claude"));
        assert!(f.deny.contains(&copies) && f.deny.contains(&code.join("proj2")), "{:?}", f.deny);
        assert!(!f.deny.contains(&code.join("proj")));
        let s = claude_settings(None, &code.join("proj"), &Hidden::default(), &f, None);
        assert!(s["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap().contains(&json!(copies.to_string_lossy())));
    }

    #[test]
    fn claude_gets_prefix_rules() {
        let d = claude_denied();
        for r in ["Bash(git commit:*)", "Bash(git push:*)", "Bash(git -c:*)", "Bash(gh:*)", "Bash(git branch:*)", "Bash(git checkout -b:*)"] {
            assert!(d.contains(&r.to_string()), "{r}");
        }
        assert!(d.iter().all(|r| !r.contains(',')), "rules are joined with commas");
    }

    #[test]
    fn a_guest_gets_the_guard_and_none_of_the_saved_keys() {
        let root = tempfile::tempdir().unwrap();
        let env = guard_env(root.path());
        let hooks = root.path().join(HOOKS_DIR);
        assert_eq!(env["GIT_CONFIG_KEY_0"], "core.hooksPath");
        assert_eq!(env["GIT_CONFIG_VALUE_0"], hooks.to_string_lossy());
        assert_eq!(env["GIT_CONFIG_COUNT"], "3");
        assert_eq!(env["GH_TOKEN"], "");
        assert_eq!(env["GIT_SSH_COMMAND"], "false");
        assert!(std::path::Path::new(&env["GH_CONFIG_DIR"]).is_dir());
        use std::os::unix::fs::PermissionsExt;
        let m = std::fs::metadata(hooks.join("reference-transaction")).unwrap();
        assert_eq!(m.permissions().mode() & 0o777, 0o755);
        // A second call leaves the file as it is.
        let before = std::fs::metadata(hooks.join("reference-transaction")).unwrap().modified().unwrap();
        ensure_hooks(root.path()).unwrap();
        assert_eq!(std::fs::metadata(hooks.join("reference-transaction")).unwrap().modified().unwrap(), before);

        let s = RunSetup { env: BTreeMap::from([("OPENAI_API_KEY".into(), "k".into()), ("CKANBAN_X".into(), "1".into())]), ..Default::default() };
        assert_eq!(run_env_in(&s, root.path()), s.env);
        let mut keys = s.env.clone();
        keys.insert("GH_TOKEN".into(), "t".into());
        keys.insert("PATH".into(), "/bin".into());
        let g = RunSetup { guest: true, env: keys, ..Default::default() };
        let e = run_env_in(&g, root.path());
        assert!(!e.contains_key("OPENAI_API_KEY"));
        assert_eq!(e["GH_TOKEN"], "");
        assert_eq!(e["CKANBAN_X"], "1");
        assert_eq!(e["PATH"], "/bin");
        assert_eq!(e["GIT_CONFIG_KEY_0"], "core.hooksPath");
    }

    /// A ticket copy's history lives in the project's own `.git`: both are named, else `git commit` without the hook
    /// setting goes through.
    #[test]
    fn claude_cant_write_the_history_of_a_ticket_copy() {
        let dir = tempfile::tempdir().unwrap();
        let d = std::fs::canonicalize(dir.path()).unwrap();
        let (main, copy) = (d.join("main"), d.join("copy"));
        let own = main.join(".git/worktrees/copy");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::create_dir_all(copy.join("sub")).unwrap();
        std::fs::write(copy.join(".git"), format!("gitdir: {}\n", own.display())).unwrap();
        std::fs::write(own.join("commondir"), "../..\n").unwrap();
        for folder in [&copy, &copy.join("sub")] {
            let s = claude_settings(None, folder, &Hidden::default(), &Fence::default(), None);
            let deny = s["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap();
            for p in [copy.join(".git"), own.clone(), main.join(".git"), folder.join("**/.git")] {
                assert!(deny.contains(&json!(p.to_string_lossy())), "{} from {}: {deny:?}", p.display(), folder.display());
            }
        }
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(claude_settings(None, plain.path(), &Hidden::default(), &Fence::default(), None)["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn a_guest_cant_read_other_tickets_or_chats() {
        let dir = tempfile::tempdir().unwrap();
        let d = std::fs::canonicalize(dir.path()).unwrap();
        let (root, home) = (d.join("data"), d.join("home"));
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(home.join(".codex/thread_history_1.sqlite"), "").unwrap();
        let mut s = RunSetup { guest: true, cwd: "/w".into(), ..Default::default() };
        s.identity.ask = Some("board/t_1/secret".into());
        let own = root.join("profiles/board/tickets/t_1");
        assert_eq!(own_ticket(&s, &root), Some(own.clone()));
        let h = hidden_in(&s, &root, &home, &d.join("claude"));
        for p in [root.clone(), home.join(".claude/projects"), d.join("claude/projects"), home.join(".codex/sessions"), home.join(".codex/thread_history_1.sqlite"), home.join(".grok/sessions"), home.join(".gemini/antigravity-cli/conversations")] {
            assert!(h.deny.contains(&p), "{}", p.display());
        }
        assert_eq!(h.allow, vec![root.join(HOOKS_DIR), own.clone()]);
        let set = claude_settings(None, Path::new("/w"), &h, &Fence::default(), Some(&own));
        assert!(set["sandbox"]["filesystem"]["denyRead"].as_array().unwrap().contains(&json!(root.to_string_lossy())));
        assert!(set["sandbox"]["filesystem"]["allowRead"].as_array().unwrap().contains(&json!(own.to_string_lossy())));
        assert_eq!(set["permissions"], json!({ "blockFileToolReadsOutsideWorkingDirectories": true, "blockReadsExemptPaths": [own.to_string_lossy()] }));
        let a = claude_allowed(Some(&own));
        assert!(a.contains(&format!("Read(/{}/**)", own.display())) && !a.iter().any(|t| ["Read", "Glob", "Grep"].contains(&t.as_str())), "{a:?}");
        // A pass that isn't one names no folder, and a run inside a hidden folder still reads its own.
        s.identity.ask = Some("../t_1/x".into());
        assert_eq!(own_ticket(&s, &root), None);
        s.cwd = root.join("work");
        assert_eq!(hidden_in(&s, &root, &home, &home.join(".claude")).allow, vec![root.join(HOOKS_DIR), root.join("work")]);
    }

    /// git in a temp folder, with the guard's environment or without it.
    fn git(dir: &Path, guard: Option<&BTreeMap<String, String>>, args: &[&str]) -> std::process::Output {
        let mut c = std::process::Command::new("git");
        c.args(args).current_dir(dir).env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t").env_remove("GIT_DIR");
        for k in ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] {
            c.env_remove(k);
        }
        if let Some(env) = guard {
            c.envs(env);
        }
        c.output().unwrap()
    }

    #[test]
    fn the_hook_refuses_saving_and_lets_the_folder_change() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        let env = guard_env(root.path());
        let ok = |o: std::process::Output| assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        ok(git(r, None, &["init", "-q", "-b", "main"]));
        ok(git(r, None, &["commit", "-q", "--allow-empty", "-m", "init"]));
        let head = git(r, None, &["rev-parse", "HEAD"]).stdout;
        // With the guard: files change, the index too, but nothing is saved.
        std::fs::write(r.join("a.txt"), "a").unwrap();
        ok(git(r, Some(&env), &["add", "a.txt"]));
        ok(git(r, Some(&env), &["status", "--short"]));
        ok(git(r, Some(&env), &["diff", "--cached"]));
        for args in [&["commit", "-qm", "x"][..], &["commit", "--no-verify", "-qm", "x"], &["branch", "x"], &["tag", "v1"], &["stash"], &["checkout", "-qb", "y"]] {
            let o = git(r, Some(&env), args);
            assert!(!o.status.success(), "git {args:?} went through");
            assert!(String::from_utf8_lossy(&o.stderr).contains(NO_SAVING), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        }
        assert_eq!(git(r, None, &["rev-parse", "HEAD"]).stdout, head);
        assert!(String::from_utf8_lossy(&git(r, None, &["status", "--short"]).stdout).contains("A  a.txt"), "the refused stash kept the change");
        // A push or fetch finds no way out.
        assert!(!git(r, Some(&env), &["fetch", r.to_str().unwrap()]).status.success());
        // Without it, the same commands work as always.
        ok(git(r, None, &["commit", "-qm", "x"]));
        ok(git(r, None, &["commit", "--no-verify", "--allow-empty", "-qm", "y"]));
        ok(git(r, None, &["branch", "x"]));
    }
}
