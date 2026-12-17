//! The few limits of a chat guest (`RunSetup::guest`). Leo, 2026-12-16: a guest is a full teammate and runs as its AI
//! would run as the ticket's own AI (the same rights, sandbox setting, network, folders, environment and tool servers,
//! read only where the ticket's own AI is), with only these rules on top:
//!
//! 1. Never saves to version history and never pushes, on every AI (`run_env`): git's settings from the environment
//!    point `core.hooksPath` at the board's `guest-hooks` folder, whose `reference-transaction` hook refuses any change
//!    to a branch, tag, the stash or HEAD (`git commit --no-verify` doesn't skip it; it runs for every ref update), but
//!    lets `git clone` make a new repository (one with no branch yet) and `git fetch` bring in remote branches and
//!    tags that name commits of a remote branch; the `pre-push` hook
//!    refuses every push, and `url.<x>.pushInsteadOf` sends every push address (also with `--no-verify`) to a transport
//!    that doesn't exist. Where the AI lets the board refuse a command, git commands that save or push and `gh` commands
//!    that publish (`gh pr create`, `gh pr merge`, `gh release create`) are refused before they run: Claude's
//!    `--disallowedTools` (`claude_denied`), Gemini's permission answers (`refused_command`; Grok asks only before
//!    edits). Codex has the hooks only. What slips past: `git -c core.hooksPath=/dev/null ...`, `GIT_CONFIG_COUNT=0
//!    git ...`, a push to a remote with its own `pushurl` and `--no-verify`, `git send-pack` on Codex and Grok, a commit
//!    kept under `refs/remotes`, writing `.git` files by hand; the guest run's check of HEAD after its turn reports a
//!    save of the ticket's own branch.
//! 2. Its board tools touch only its own ticket: the Ask pass on its board tool server (`runloop::ask::ask_gate`), the
//!    daemon refusing a guest's process that leaves the pass out (`guard::from_guest`) and the `ckanban` command
//!    refusing a guest.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::RunSetup;

/// The folder (in the board's data folder) git's `core.hooksPath` names for a guest's commands.
pub const HOOKS_DIR: &str = "guest-hooks";
/// What a guest hears when it tries to save to version history.
pub const NO_SAVING: &str = "A chat guest can't save to version history; the ticket's own AI does that.";
/// What a guest hears when it tries to push.
pub const NO_PUSHING: &str = "A chat guest can't push; the ticket's own AI saves and sends the work.";
const NO_GIT_SETTINGS: &str = "A chat guest can't change git's settings to get around its limits.";
const NO_PUBLISH: &str = "A chat guest can't open, merge or publish on GitHub; the ticket's own AI does that.";
const NO_BOARD: &str = "A chat guest can't use the ckanban command; it reads its ticket with the board tools.";
/// The transport every push address is sent to (`url.<this>.pushInsteadOf` with an empty prefix): git has no such
/// transport, so the push ends before it connects, with this name in the error.
pub const NO_PUSH_TRANSPORT: &str = "a-chat-guest-cant-push::";

/// The `reference-transaction` hook: in state `prepared`, an update of a branch, the stash or HEAD makes git abort the
/// whole change before anything is written. A repository with no branch at all (one `git clone` or `git init` is
/// making) is new, not the ticket's history: everything goes there. Remote branches may change (a fetch; pushing is
/// refused on its own), and a tag only when it names a commit a remote branch has or is receiving in this
/// transaction. It reads nothing the git command was started with. `git` is the one git
/// runs hooks with (git puts its own folder first on the hook's PATH).
pub fn hook_script() -> String {
    format!(
        r#"#!/bin/sh
# ckanban: a chat guest may change files, fetch and clone, but never saves to version history.
[ "$1" = prepared ] || exit 0
[ -z "$(git for-each-ref --count=1 refs/heads)" ] && exit 0
refuse() {{ echo "{NO_SAVING}" >&2; exit 1; }}
# A batched fetch can deliver tags before their remote branches are visible to for-each-ref.
# Check tags after reading the entire transaction, regardless of the order Git sends it in.
tips=
tags=
while read -r old new ref; do
  case "$ref" in
    refs/remotes/*)
      case "$new" in *[!0-9a-f]*) continue ;; esac
      tips="$tips $new" ;;
    refs/tags/*)
      case "$new" in *[!0-9a-f]*) refuse ;; esac
      tags="$tags $new" ;;
    refs/heads/*|refs/stash|HEAD) refuse ;;
  esac
done
for tag in $tags; do
  c=$(git rev-parse -q --verify "$tag^{{commit}}" 2>/dev/null) || refuse
  [ -n "$(git for-each-ref --count=1 --contains "$c" refs/remotes)" ] && continue
  for tip in $tips; do
    git merge-base --is-ancestor "$c" "$tip" 2>/dev/null && continue 2
  done
  refuse
done
exit 0
"#
    )
}

/// The `pre-push` hook: every push is refused.
pub fn pre_push_script() -> String {
    format!("#!/bin/sh\n# ckanban: a chat guest never pushes.\necho \"{NO_PUSHING}\" >&2\nexit 1\n")
}

/// Writes the hooks (executable) into `<root>/guest-hooks` once; later calls only check them. Returns the folder.
pub fn ensure_hooks(root: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let dir = root.join(HOOKS_DIR);
    std::fs::create_dir_all(&dir)?;
    for (name, want) in [("reference-transaction", hook_script()), ("pre-push", pre_push_script())] {
        let hook = dir.join(name);
        let same = std::fs::read_to_string(&hook).is_ok_and(|h| h == want);
        let exec = std::fs::metadata(&hook).is_ok_and(|m| m.permissions().mode() & 0o111 == 0o111);
        if !same || !exec {
            let tmp = dir.join(format!(".{name}.{}", std::process::id()));
            std::fs::write(&tmp, want)?;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
            std::fs::rename(&tmp, &hook)?;
        }
    }
    Ok(dir)
}

/// git's settings for a guest's run (rule 1), with the hooks written into `<root>/guest-hooks`.
pub fn guard_env(root: &Path) -> BTreeMap<String, String> {
    let dir = match ensure_hooks(root) {
        Ok(d) => d,
        Err(e) => {
            // The push address setting below still holds; only the hook layer is missing.
            eprintln!("[guest] can't write the guest git hooks in {}: {e}", root.display());
            root.join(HOOKS_DIR)
        }
    };
    let config = [("core.hooksPath".to_string(), dir.to_string_lossy().into_owned()), (format!("url.{NO_PUSH_TRANSPORT}.pushInsteadOf"), String::new())];
    let mut env = BTreeMap::new();
    env.insert("GIT_CONFIG_COUNT".to_string(), config.len().to_string());
    for (i, (k, v)) in config.into_iter().enumerate() {
        env.insert(format!("GIT_CONFIG_KEY_{i}"), k);
        env.insert(format!("GIT_CONFIG_VALUE_{i}"), v);
    }
    env
}

/// What a run adds to its environment (`RunSetup::env`): `env` as given, and for a guest git's settings on top.
pub fn run_env(s: &RunSetup) -> BTreeMap<String, String> {
    run_env_in(s, &ckanban_core::DataDir::from_env().root)
}

/// `run_env` with the board's data folder given.
pub fn run_env_in(s: &RunSetup, root: &Path) -> BTreeMap<String, String> {
    let mut env = s.env.clone();
    if s.guest {
        env.extend(guard_env(root));
    }
    env
}

/// Claude's `--disallowedTools` rules for a guest (rule 1): git commands that save, push or move branches, git's own
/// setting switches (`git -c core.hooksPath=/dev/null` would skip the hook), `gh` commands that publish and the board's
/// own command. Prefix rules are one layer, not a wall: `sh -c "git commit"`, a script file or an alias gets past them,
/// which the hooks and the guest run's after-turn check are there for.
pub fn claude_denied() -> Vec<String> {
    [
        "git commit", "git push", "git merge", "git rebase", "git reset", "git checkout -b", "git checkout -B", "git checkout --orphan",
        "git switch -c", "git switch -C", "git switch --create", "git switch --force-create", "git switch --orphan", "git branch", "git tag",
        "git stash", "git cherry-pick", "git am", "git update-ref", "git revert", "git pull", "git symbolic-ref", "git worktree",
        "git filter-branch", "git replace", "git notes", "git send-pack", "git http-push", "git receive-pack", "git -c", "git --config-env", "gh pr create", "gh pr merge", "gh release create", "ckanban", "ckanban-rs",
    ]
    .iter()
    .map(|c| format!("Bash({c}:*)"))
    .collect()
}

/// The folder of the ticket a guest was asked in, from its Ask pass (`<board>/<ticket>/<secret>`).
pub fn own_ticket(s: &RunSetup, root: &Path) -> Option<PathBuf> {
    let mut parts = s.identity.ask.as_deref()?.split('/');
    let (slug, id) = (parts.next()?, parts.next()?);
    let plain = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    (plain(slug) && plain(id)).then(|| root.join("profiles").join(slug).join("tickets").join(id))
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

/// Why a guest may not run this shell command line (Gemini's and Grok's permission answers): None when it may. Looks at
/// every simple command, through `sh -c`, `eval`, `$(...)`, `env`, `sudo` and the like. It refuses git commands that
/// save, push or move branches, git setting switches that would skip the hooks (`-c core.hooksPath`, `GIT_CONFIG_*`),
/// `gh` commands that publish and the board's own command. A command it can't see into (a script file, an alias) gets
/// past it.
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
        "gh" => refused_gh(args),
        "ckanban" | "ckanban-rs" => Some(NO_BOARD),
        _ => None,
    }
}

/// `gh` commands that publish: a pull request opened or merged, a release made. Reading works as for any run.
fn refused_gh(args: &[String]) -> Option<&'static str> {
    let mut words = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if ["-R", "--repo", "--hostname"].contains(&a) {
            i += 2;
            continue;
        }
        if !a.starts_with('-') {
            words.push(a);
        }
        i += 1;
    }
    matches!(words.as_slice(), ["pr", "create" | "merge", ..] | ["release", "create", ..]).then_some(NO_PUBLISH)
}

/// The git global options that take a value as the next word.
const GIT_VALUE_OPTS: &[&str] = &["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--list-cmds", "--attr-source"];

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
        "commit" | "push" | "send-pack" | "http-push" | "receive-pack" | "merge" | "rebase" | "reset" | "cherry-pick" | "am" | "update-ref" | "revert" | "pull" | "symbolic-ref" | "worktree" | "filter-branch" | "replace" | "notes" => true,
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
            "gh pr merge 3 --squash",
            "/opt/homebrew/bin/gh -R a/b pr create --fill",
            "gh release create v1",
            "git send-pack ssh://h/r HEAD:refs/heads/x",
            "git --attr-source clone commit -am x",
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
            "gh pr view 3",
            "gh repo view",
            "gh auth status",
            "gh api repos/a/b/pulls",
            "git fetch origin",
            "git clone https://github.com/a/b",
            "curl -X POST https://x",
            "npm install left-pad",
            "pip install requests",
            "launchctl list",
        ] {
            assert_eq!(refused_command(c), None, "should allow: {c}");
        }
        assert_eq!(refused_command("git commit -m x"), Some(NO_SAVING));
        assert_eq!(refused_command("gh pr create"), Some(NO_PUBLISH));
    }

    #[test]
    fn claude_gets_prefix_rules() {
        let d = claude_denied();
        for r in ["Bash(git commit:*)", "Bash(git push:*)", "Bash(git -c:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Bash(gh release create:*)", "Bash(git branch:*)", "Bash(git checkout -b:*)"] {
            assert!(d.contains(&r.to_string()), "{r}");
        }
        assert!(d.iter().all(|r| !r.contains(',')), "rules are joined with commas");
        assert!(!d.contains(&"Bash(gh:*)".to_string()) && !d.contains(&"Bash(git -C:*)".to_string()), "reading with gh and git -C works");
    }

    #[test]
    fn a_guest_gets_the_hooks() {
        let root = tempfile::tempdir().unwrap();
        let env = guard_env(root.path());
        let hooks = root.path().join(HOOKS_DIR);
        assert_eq!(env["GIT_CONFIG_KEY_0"], "core.hooksPath");
        assert_eq!(env["GIT_CONFIG_VALUE_0"], hooks.to_string_lossy());
        assert_eq!(env["GIT_CONFIG_COUNT"], "2");
        assert_eq!(env["GIT_CONFIG_KEY_1"], format!("url.{NO_PUSH_TRANSPORT}.pushInsteadOf"));
        assert_eq!(env["GIT_CONFIG_VALUE_1"], "");
        use std::os::unix::fs::PermissionsExt;
        for h in ["reference-transaction", "pre-push"] {
            let m = std::fs::metadata(hooks.join(h)).unwrap();
            assert_eq!(m.permissions().mode() & 0o777, 0o755, "{h}");
        }
        // A second call leaves the file as it is.
        let before = std::fs::metadata(hooks.join("reference-transaction")).unwrap().modified().unwrap();
        ensure_hooks(root.path()).unwrap();
        assert_eq!(std::fs::metadata(hooks.join("reference-transaction")).unwrap().modified().unwrap(), before);

        // Not a guest: the environment as given, no hooks.
        let s = RunSetup { env: BTreeMap::from([("OPENAI_API_KEY".into(), "k".into()), ("CKANBAN_X".into(), "1".into())]), ..Default::default() };
        assert_eq!(run_env_in(&s, root.path()), s.env);
    }

    /// Leo, 2026-12-16: a guest's run gets the environment a normal run gets (the board's saved keys, the user's ssh
    /// agent and GitHub sign-in), with only the git hooks on top.
    #[test]
    fn a_guest_gets_the_environment_of_a_normal_run() {
        let root = tempfile::tempdir().unwrap();
        let keys = BTreeMap::from([("OPENAI_API_KEY".to_string(), "k".to_string()), ("GH_TOKEN".into(), "t".into()), ("SSH_AUTH_SOCK".into(), "/s".into())]);
        let e = run_env_in(&RunSetup { guest: true, env: keys.clone(), ..Default::default() }, root.path());
        for (k, v) in &keys {
            assert_eq!(e.get(k), Some(v), "{k}");
        }
        for k in ["GIT_SSH_COMMAND", "GIT_ASKPASS", "GH_CONFIG_DIR", "GIT_TERMINAL_PROMPT"] {
            assert!(!e.contains_key(k), "{k}");
        }
        let n = e["GIT_CONFIG_COUNT"].parse::<usize>().unwrap();
        let keys: Vec<&str> = (0..n).map(|i| e[&format!("GIT_CONFIG_KEY_{i}")].as_str()).collect();
        assert!(keys.contains(&"core.hooksPath") && !keys.contains(&"protocol.allow") && !keys.contains(&"credential.helper"), "{keys:?}");
    }

    /// Fetching and cloning work; pushing is refused (also with `--no-verify`), and so is saving.
    #[test]
    fn a_guest_fetches_and_clones_but_never_pushes() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let env = guard_env(root.path());
        let d = tempfile::tempdir().unwrap();
        let (src, work) = (d.path().join("src"), d.path().join("work"));
        let ok = |o: std::process::Output| assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        std::fs::create_dir_all(&src).unwrap();
        ok(git(&src, None, &["init", "-q", "-b", "main"]));
        ok(git(&src, None, &["commit", "-q", "--allow-empty", "-m", "a"]));
        ok(git(&src, None, &["tag", "v1"]));
        ok(git(d.path(), None, &["clone", "-q", src.to_str().unwrap(), work.to_str().unwrap()]));
        let atomic = d.path().join("atomic");
        ok(git(d.path(), None, &["clone", "-q", src.to_str().unwrap(), atomic.to_str().unwrap()]));
        ok(git(&src, None, &["commit", "-q", "--allow-empty", "-m", "b"]));
        ok(git(&src, None, &["tag", "v2"]));
        // A clone of another repository and a fetch with its new tags.
        ok(git(d.path(), Some(&env), &["clone", "-q", src.to_str().unwrap(), d.path().join("other").to_str().unwrap()]));
        ok(git(&work, Some(&env), &["fetch", "-q", "--tags"]));
        // Force a single transaction even on Git versions that fetch tags separately.
        ok(git(&atomic, Some(&env), &["fetch", "-q", "--atomic", "--tags"]));
        assert_eq!(git(&atomic, None, &["rev-parse", "v2"]).stdout, git(&src, None, &["rev-parse", "HEAD"]).stdout);
        // A remote branch arriving alongside an unrelated tag must not make that tag acceptable.
        ok(git(&src, None, &["commit", "-q", "--allow-empty", "-m", "next"]));
        let unrelated = git(&src, None, &["commit-tree", "-m", "unrelated", "HEAD^{tree}"]);
        ok(git(&src, None, &["tag", "unrelated", String::from_utf8_lossy(&unrelated.stdout).trim()]));
        let denied = git(&atomic, Some(&env), &["fetch", "-q", "--atomic", "--tags"]);
        assert!(!denied.status.success() && String::from_utf8_lossy(&denied.stderr).contains(NO_SAVING));
        // A fetch can't move a branch or HEAD.
        assert!(!git(&work, Some(&env), &["fetch", "-q", "origin", "main:refs/heads/x"]).status.success());
        let head = git(&work, None, &["rev-parse", "HEAD"]).stdout;
        for args in [&["push", "-q", "origin", "HEAD:refs/heads/y"][..], &["push", "-q", "--no-verify", "origin", "HEAD:refs/heads/y"], &["push", "-q", "--no-verify", src.to_str().unwrap(), "HEAD:refs/heads/y"]] {
            let o = git(&work, Some(&env), args);
            assert!(!o.status.success(), "git {args:?} went through");
        }
        assert!(String::from_utf8_lossy(&git(&work, Some(&env), &["push", "origin", "HEAD:refs/heads/y"]).stderr).contains("cant-push"), "the push address goes nowhere");
        assert!(!git(&src, None, &["rev-parse", "--verify", "-q", "refs/heads/y"]).status.success(), "nothing reached the other repository");
        assert_eq!(git(&work, None, &["rev-parse", "HEAD"]).stdout, head);
        assert!(!git(&work, Some(&env), &["commit", "-q", "--allow-empty", "-m", "c"]).status.success());
    }

    /// The security review's tries (2026-12-16): a fake `ps` first on PATH, an option the hook didn't know and a folder
    /// whose name holds " clone " made a commit pass when the hook read the git command; it reads none of that now.
    #[test]
    fn nothing_the_command_says_makes_a_commit_pass() {
        if std::process::Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let env = guard_env(root.path());
        let d = tempfile::tempdir().unwrap();
        let r = d.path().join("repo");
        std::fs::create_dir_all(&r).unwrap();
        let ok = |o: std::process::Output| assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        ok(git(&r, None, &["init", "-q", "-b", "main"]));
        ok(git(&r, None, &["commit", "-q", "--allow-empty", "-m", "a"]));
        let head = git(&r, None, &["rev-parse", "HEAD"]).stdout;
        let fake = d.path().join("fake");
        std::fs::create_dir_all(&fake).unwrap();
        std::fs::write(fake.join("ps"), "#!/bin/sh\necho git clone x y\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(fake.join("ps"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut fake_path = env.clone();
        fake_path.insert("PATH".into(), format!("{}:{}", fake.display(), std::env::var("PATH").unwrap_or_default()));
        assert!(!git(&r, Some(&fake_path), &["commit", "-q", "--allow-empty", "-m", "b"]).status.success(), "a fake ps");
        assert!(!git(&r, Some(&env), &["--attr-source", "clone", "commit", "-q", "--allow-empty", "-m", "b"]).status.success(), "--attr-source clone");
        let link = d.path().join("x clone");
        std::os::unix::fs::symlink(&r, &link).unwrap();
        assert!(!git(d.path(), Some(&env), &["-C", link.to_str().unwrap(), "commit", "-q", "--allow-empty", "-m", "b"]).status.success(), "a folder named clone");
        assert!(!git(&r, Some(&env), &["branch", "-f", "main", "HEAD"]).status.success());
        // A tag that names the guest's own new work is a save too; one on a commit a remote branch has is not.
        let own = String::from_utf8(git(&r, None, &["commit-tree", "-m", "c", "HEAD^{tree}"]).stdout).unwrap();
        assert!(!git(&r, Some(&env), &["tag", "t1", own.trim()]).status.success());
        assert_eq!(git(&r, None, &["rev-parse", "HEAD"]).stdout, head);
        // A brand-new repository takes its first commits.
        let fresh = d.path().join("fresh");
        std::fs::create_dir_all(&fresh).unwrap();
        ok(git(&fresh, Some(&env), &["init", "-q", "-b", "main"]));
        ok(git(&fresh, Some(&env), &["commit", "-q", "--allow-empty", "-m", "first"]));
    }

    /// git in a temp folder, with the guard's environment or without it.
    fn git(dir: &Path, guard: Option<&BTreeMap<String, String>>, args: &[&str]) -> std::process::Output {
        let mut c = std::process::Command::new("git");
        c.args(args).current_dir(dir).env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t").env_remove("GIT_DIR");
        for k in ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"] {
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
        // Without it, the same commands work as always.
        ok(git(r, None, &["commit", "-qm", "x"]));
        ok(git(r, None, &["commit", "--no-verify", "--allow-empty", "-qm", "y"]));
        ok(git(r, None, &["branch", "x"]));
    }
}
