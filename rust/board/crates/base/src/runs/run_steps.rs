//! What one run did, from its events (`RunOutput::events`, the run log's format): the few commands worth a look
//! (they reach outside the run's own folder or can't be taken back: pushes, publishing, installs, deletes outside
//! the folder, data sent online) and the files its tools read, changed or tried to change but couldn't.
//!
//! Pure: no file or process access. `runloop/run_steps.rs` saves the result at the run's end. Shell commands are
//! read with a small word splitter (quotes, `&&`, `||`, `;`, `|`, heredocs, `bash -c "..."`), not a real shell, so
//! a command hidden behind variables or `eval` is missed; the list is a pointer for the user, not a guard.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use serde_json::{Value, json};

/// Kept per run (the counts stay whole). A run that reads thousands of files keeps only the first ones.
pub const RISKY_KEPT: usize = 40;
pub const FILES_KEPT: usize = 150;
pub const TRIED_KEPT: usize = 40;
/// Characters kept of a command and of a refusal's reason.
const COMMAND_CHARS: usize = 300;
const WHY_CHARS: usize = 160;

const EDIT_TOOLS: [&str; 4] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const READ_TOOLS: [&str; 2] = ["Read", "NotebookRead"];

/// Where the run works and which other folders are its own (temp folders, the board's data folder).
pub struct Places {
    /// The run's folder: its copy of the project, or the project folder for a run working in place.
    pub root: PathBuf,
    /// The same folder with links followed (`/var/folders/...` is `/private/var/folders/...` on macOS): a tool's
    /// absolute path may use either form, as the process's own working folder is always the real one.
    pub real_root: Option<PathBuf>,
    pub home: PathBuf,
    /// Folders whose changes never count as outside (temp folders, `~/.claude-kanban`, `~/.claude`).
    pub own: Vec<PathBuf>,
}

impl Places {
    pub fn new(root: &Path, home: &Path, tmpdir: Option<&Path>) -> Places {
        let mut own: Vec<PathBuf> = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].iter().map(PathBuf::from).collect();
        if let Some(t) = tmpdir {
            own.push(t.to_path_buf());
        }
        own.push(home.join(".claude-kanban"));
        own.push(home.join(".claude"));
        Places { root: normalize(root), real_root: None, home: home.to_path_buf(), own }
    }

    /// Also takes `real` (the run folder with links followed) as the run's folder, when it differs.
    pub fn with_real_root(mut self, real: Option<PathBuf>) -> Places {
        self.real_root = real.map(|r| normalize(&r)).filter(|r| *r != self.root);
        self
    }

    /// The path inside the run's folder, by either name of that folder.
    fn in_root<'a>(&self, p: &'a Path) -> Option<&'a Path> {
        p.strip_prefix(&self.root).ok().or_else(|| self.real_root.as_ref().and_then(|r| p.strip_prefix(r).ok()))
    }

    /// The path as the user reads it: from the run's folder when inside it, else with `~` for the home folder.
    pub fn show(&self, p: &Path) -> String {
        if let Some(r) = self.in_root(p) {
            let s = r.to_string_lossy().into_owned();
            return if s.is_empty() { ".".into() } else { s };
        }
        if let Ok(r) = p.strip_prefix(&self.home) {
            return format!("~/{}", r.to_string_lossy());
        }
        p.to_string_lossy().into_owned()
    }

    /// Outside the run's folder and outside its own places.
    fn outside(&self, p: &Path) -> bool {
        self.in_root(p).is_none() && !self.own.iter().any(|o| p.starts_with(o))
    }

    /// A shell word as an absolute path from `cwd`; None when it can't be known (another variable, a subshell).
    fn resolve(&self, word: &str, cwd: &Path) -> Option<PathBuf> {
        let w = if word == "~" || word == "$HOME" || word == "${HOME}" {
            self.home.to_string_lossy().into_owned()
        } else if let Some(rest) = word.strip_prefix("~/").or_else(|| word.strip_prefix("$HOME/")).or_else(|| word.strip_prefix("${HOME}/")) {
            self.home.join(rest).to_string_lossy().into_owned()
        } else {
            word.to_string()
        };
        if w.contains('$') || w.contains('`') || w.is_empty() {
            return None;
        }
        let p = Path::new(&w);
        Some(normalize(&if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) }))
    }
}

/// `a/./b/../c` as `a/c`, without touching the disk.
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// One command worth a look. kind: push, publish, install, delete, history, network, admin, outside.
#[derive(Debug, Clone, PartialEq)]
pub struct Risky {
    pub kind: &'static str,
    pub label: String,
    /// The piece of the command line that did it (`git push origin main`, not the whole script around it).
    pub piece: String,
}

fn risky(kind: &'static str, label: &str) -> Risky {
    Risky { kind, label: label.into(), piece: String::new() }
}

/// Words joined back for the user: quoted when they hold a space.
fn join_words(words: &[String]) -> String {
    let redirect = |w: &str| w.trim_start_matches(|c: char| c.is_ascii_digit()).starts_with(['>', '&']) && w.chars().all(|c| c.is_ascii_digit() || c == '>' || c == '&');
    words.iter().filter(|w| !redirect(w)).map(|w| if w.is_empty() || w.contains(char::is_whitespace) { format!("'{w}'") } else { w.clone() }).collect::<Vec<_>>().join(" ")
}

// ---- splitting a command line ----

/// How a piece of a command line is joined to the one before it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Join {
    Start,
    Pipe,
    Other,
}

/// The command line without heredoc bodies (a commit message that mentions `rm -rf /` is text, not a command).
fn drop_heredocs(cmd: &str) -> String {
    let mut out = String::new();
    let mut until: Option<String> = None;
    for line in cmd.lines() {
        if let Some(end) = &until {
            if line.trim() == end {
                until = None;
            }
            continue;
        }
        out.push_str(line);
        out.push('\n');
        if let Some(i) = line.find("<<") {
            let rest = line[i + 2..].trim_start_matches('-').trim_start();
            let word: String = rest.trim_start_matches(['\'', '"']).chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
            if !word.is_empty() {
                until = Some(word);
            }
        }
    }
    out
}

/// The command line as pieces of words, each with how it joins the one before (`|` or anything else).
fn split(cmd: &str) -> Vec<(Join, Vec<String>)> {
    let src = drop_heredocs(cmd);
    let mut out: Vec<(Join, Vec<String>)> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut has_word = false;
    let mut join = Join::Start;
    let (mut single, mut double) = (false, false);
    let mut chars = src.chars().peekable();
    let end_word = |words: &mut Vec<String>, word: &mut String, has: &mut bool| {
        if *has {
            words.push(std::mem::take(word));
            *has = false;
        }
    };
    while let Some(c) = chars.next() {
        if single {
            if c == '\'' {
                single = false;
            } else {
                word.push(c);
            }
            continue;
        }
        if double {
            match c {
                '"' => double = false,
                '\\' => {
                    if let Some(n) = chars.next() {
                        word.push(n);
                    }
                }
                _ => word.push(c),
            }
            continue;
        }
        match c {
            '\'' => {
                single = true;
                has_word = true;
            }
            '"' => {
                double = true;
                has_word = true;
            }
            '\\' => {
                if let Some(n) = chars.next()
                    && n != '\n'
                {
                    word.push(n);
                    has_word = true;
                }
            }
            ' ' | '\t' => end_word(&mut words, &mut word, &mut has_word),
            // `2>&1`, `&>file`: part of a redirect, not a new command.
            '&' if word.ends_with('>') || chars.peek() == Some(&'>') => {
                word.push(c);
                has_word = true;
            }
            '\n' | ';' | '&' | '|' | '(' | ')' => {
                end_word(&mut words, &mut word, &mut has_word);
                let next = match c {
                    '|' if chars.peek() == Some(&'|') => {
                        chars.next();
                        Join::Other
                    }
                    '|' => Join::Pipe,
                    '&' if chars.peek() == Some(&'&') => {
                        chars.next();
                        Join::Other
                    }
                    _ => Join::Other,
                };
                if !words.is_empty() {
                    out.push((join, std::mem::take(&mut words)));
                }
                join = next;
            }
            _ => {
                word.push(c);
                has_word = true;
            }
        }
    }
    end_word(&mut words, &mut word, &mut has_word);
    if !words.is_empty() {
        out.push((join, words));
    }
    out
}

fn base(w: &str) -> &str {
    w.rsplit('/').next().unwrap_or(w)
}

fn flag(w: &str) -> bool {
    w.starts_with('-') && w.len() > 1
}

/// The words without leading `FOO=bar`, `env`, `time`, `nohup`, `command`, `exec`; and whether `sudo` led them.
fn strip_prefixes(words: &[String]) -> (&[String], bool) {
    let mut w = words;
    let mut sudo = false;
    while let Some(first) = w.first() {
        let b = base(first);
        let assign = first.contains('=') && !first.starts_with('=') && first.split('=').next().is_some_and(|k| k.chars().all(|c| c.is_alphanumeric() || c == '_'));
        if assign || matches!(b, "env" | "time" | "nohup" | "command" | "exec" | "builtin") {
            w = &w[1..];
        } else if b == "sudo" || b == "doas" {
            sudo = true;
            w = &w[1..];
            while w.first().is_some_and(|x| flag(x)) {
                w = &w[1..];
            }
        } else {
            break;
        }
    }
    (w, sudo)
}

/// The first words that aren't flags (subcommands), after skipping each flag in `with_value` and its value.
fn positional<'a>(args: &'a [String], with_value: &[&str]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if with_value.contains(&a) {
            i += 2;
            continue;
        }
        if !flag(a) {
            out.push(a);
        }
        i += 1;
    }
    out
}

fn has(args: &[String], any: &[&str]) -> bool {
    args.iter().any(|a| any.contains(&a.as_str()))
}

/// A curl call that sends data (a method other than GET or HEAD, a body, a form or an upload).
fn curl_sends(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let method = |m: &str| !m.eq_ignore_ascii_case("GET") && !m.eq_ignore_ascii_case("HEAD") && !m.is_empty();
        if let Some(long) = a.strip_prefix("--") {
            let (name, val) = long.split_once('=').map_or((long, None), |(n, v)| (n, Some(v)));
            if name.starts_with("data") || matches!(name, "form" | "form-string" | "upload-file" | "json") {
                return true;
            }
            if name == "request" {
                let m = val.map(str::to_string).or_else(|| args.get(i + 1).cloned()).unwrap_or_default();
                if method(&m) {
                    return true;
                }
            }
        } else if let Some(short) = a.strip_prefix('-').filter(|s| !s.is_empty()) {
            for (j, c) in short.char_indices() {
                match c {
                    'd' | 'F' | 'T' => return true,
                    'X' => {
                        let rest = &short[j + 1..];
                        let m = if rest.is_empty() { args.get(i + 1).cloned().unwrap_or_default() } else { rest.to_string() };
                        if method(&m) {
                            return true;
                        }
                        break;
                    }
                    _ => {}
                }
            }
        }
        i += 1;
    }
    false
}

/// `user@host:path` or `host:path` (not a local path, not a URL).
fn remote_spec(w: &str) -> bool {
    !flag(w) && !w.starts_with('/') && !w.starts_with('.') && !w.contains("://") && w.split_once(':').is_some_and(|(h, _)| !h.is_empty() && !h.contains('/'))
}

const SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "fish"];

/// The steps worth a look in one shell command line. root: the run's folder (where the shell starts).
pub fn classify(cmd: &str, places: &Places) -> Vec<Risky> {
    let mut out = Vec::new();
    let mut seen: HashSet<(&'static str, String, String)> = HashSet::new();
    classify_into(cmd, places, &places.root.clone(), 0, &mut out, &mut seen);
    out
}

fn classify_into(cmd: &str, places: &Places, start: &Path, depth: u8, out: &mut Vec<Risky>, seen: &mut HashSet<(&'static str, String, String)>) {
    let mut cwd = start.to_path_buf();
    let mut prev_fetch = false;
    for (join, words) in split(cmd) {
        let (w, sudo) = strip_prefixes(&words);
        let piece = clip(&join_words(&words), COMMAND_CHARS);
        let mut add = |mut r: Risky| {
            r.piece = piece.clone();
            if seen.insert((r.kind, r.label.clone(), r.piece.clone())) {
                out.push(r);
            }
        };
        if sudo {
            add(risky("admin", "Ran as administrator"));
        }
        let Some(first) = w.first() else {
            prev_fetch = false;
            continue;
        };
        let name = base(first);
        let args = &w[1..];
        // `curl … | sh`: a script from the internet runs here.
        let from_stdin = args.iter().all(|a| flag(a) && a != "-c" && a != "-lc" && a != "-m") || args.first().is_some_and(|a| a == "-");
        if join == Join::Pipe && prev_fetch && (SHELLS.contains(&name) || name.starts_with("python")) && from_stdin {
            add(risky("install", "Ran a script from the internet"));
        }
        prev_fetch = matches!(name, "curl" | "wget");
        match name {
            "cd" | "pushd" => {
                if let Some(d) = args.iter().find(|a| !flag(a)).and_then(|a| places.resolve(a, &cwd)) {
                    cwd = d;
                }
            }
            n if SHELLS.contains(&n) && depth < 3 => {
                if let Some(i) = args.iter().position(|a| a == "-c" || a == "-lc")
                    && let Some(inner) = args.get(i + 1)
                {
                    classify_into(inner, places, &cwd, depth + 1, out, seen);
                }
            }
            "git" => git(args, places, &cwd, &mut add),
            "gh" => gh(args, &mut add),
            "npm" | "pnpm" | "yarn" | "bun" => {
                let pos = positional(args, &[]);
                let global = has(args, &["-g", "--global"]) || (name == "yarn" && pos.first() == Some(&"global"));
                match pos.first().copied() {
                    Some("publish") => add(risky("publish", "Published a package")),
                    Some("install" | "i" | "add" | "uninstall" | "remove" | "rm" | "global") if global => add(risky("install", "Installed or removed a program for the whole Mac")),
                    _ => {}
                }
            }
            "cargo" => match positional(args, &[]).first().copied() {
                Some("publish") => add(risky("publish", "Published a package")),
                Some("install" | "uninstall") => add(risky("install", "Installed or removed a program for the whole Mac")),
                _ => {}
            },
            "brew" => {
                if matches!(positional(args, &[]).first().copied(), Some("install" | "upgrade" | "reinstall" | "uninstall" | "remove" | "rm" | "tap" | "untap")) {
                    add(risky("install", "Installed or removed a program for the whole Mac"));
                }
            }
            n if n == "pip" || n == "pip3" || n == "pipx" || n.starts_with("python") || n == "uv" => {
                let pos = positional(args, &["-m"]);
                let pip_m = args.windows(2).any(|p| p[0] == "-m" && p[1] == "pip");
                let tool = n == "uv" && pos.first() == Some(&"tool");
                let verb = if tool { pos.get(1) } else { pos.first() };
                let pip = n.starts_with("pip") || pip_m || tool;
                if pip && matches!(verb.copied(), Some("install" | "uninstall")) && !has(args, &["--dry-run"]) {
                    add(risky("install", "Installed or removed a program for the whole Mac"));
                }
            }
            "gem" | "go" | "apt" | "apt-get" | "yum" | "dnf" | "port" | "mas" => match positional(args, &[]).first().copied() {
                Some("push") if name == "gem" => add(risky("publish", "Published a package")),
                Some("install" | "uninstall" | "remove") => add(risky("install", "Installed or removed a program for the whole Mac")),
                _ => {}
            },
            "twine" if positional(args, &[]).first() == Some(&"upload") => add(risky("publish", "Published a package")),
            "docker" | "podman" if positional(args, &[]).first() == Some(&"push") => add(risky("publish", "Published a package")),
            "vercel" | "netlify" | "wrangler" | "fly" | "flyctl" | "firebase" | "heroku" => {
                let pos = positional(args, &[]);
                let deploy = matches!(pos.first().copied(), Some("deploy" | "publish")) || (name == "vercel" && (pos.is_empty() || has(args, &["--prod"])));
                if deploy {
                    add(risky("publish", "Deployed a site or app"));
                }
            }
            "curl" | "http" | "https" | "xh" if curl_sends(args) => add(risky("network", "Sent data to a website")),
            "wget" if args.iter().any(|a| a.starts_with("--post-") || a.starts_with("--method") || a.starts_with("--body-")) => {
                add(risky("network", "Sent data to a website"));
            }
            "scp" | "sftp" | "rsync" if args.iter().any(|a| remote_spec(a)) => add(risky("network", "Copied files to or from another computer")),
            "ssh" if positional(args, &["-i", "-p", "-l", "-o", "-F", "-J"]).len() > 1 => add(risky("network", "Ran a command on another computer")),
            "rm" | "rmdir" | "unlink" | "shred" | "trash" | "srm" => {
                if args.iter().filter(|a| !flag(a)).any(|a| places.resolve(a, &cwd).is_some_and(|p| places.outside(&p))) {
                    add(risky("delete", "Deleted files outside this ticket's folder"));
                }
            }
            "mv" => {
                let paths: Vec<&String> = args.iter().filter(|a| !flag(a)).collect();
                let sources = &paths[..paths.len().saturating_sub(1)];
                if sources.iter().any(|a| places.resolve(a, &cwd).is_some_and(|p| places.outside(&p))) {
                    add(risky("delete", "Moved files away from outside this ticket's folder"));
                }
            }
            "find" if has(args, &["-delete"]) || args.windows(2).any(|p| p[0] == "-exec" && matches!(base(&p[1]), "rm" | "rmdir")) => {
                let dir = args.iter().take_while(|a| !flag(a)).filter_map(|a| places.resolve(a, &cwd)).next().unwrap_or_else(|| cwd.clone());
                if places.outside(&dir) {
                    add(risky("delete", "Deleted files outside this ticket's folder"));
                }
            }
            _ => {}
        }
    }
}

fn git(args: &[String], places: &Places, cwd: &Path, add: &mut impl FnMut(Risky)) {
    let mut here = cwd.to_path_buf();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-C" => {
                if let Some(d) = args.get(i + 1).and_then(|a| places.resolve(a, &here)) {
                    here = d;
                }
                i += 2;
            }
            "-c" | "--git-dir" | "--work-tree" | "--namespace" => i += 2,
            a if flag(a) => i += 1,
            _ => break,
        }
    }
    let Some(sub) = args.get(i).map(String::as_str) else { return };
    let rest = &args[i + 1..];
    let outside = places.outside(&here);
    match sub {
        "push" => {
            let short_f = |a: &str| a.starts_with('-') && !a.starts_with("--") && a.contains('f');
            let force = rest.iter().any(|a| short_f(a) || matches!(a.as_str(), "--force" | "--mirror") || a.starts_with("--force-with-lease") || (a.starts_with('+') && a.len() > 1));
            let delete = has(rest, &["-d", "--delete"]) || rest.iter().any(|a| a.starts_with(':') && a.len() > 1);
            if force {
                add(risky("history", "Force-pushed, which can replace work online"));
            } else if delete {
                add(risky("history", "Deleted a branch online"));
            } else if !has(rest, &["-n", "--dry-run"]) {
                add(risky("push", "Pushed to the online copy"));
            }
        }
        "branch" if has(rest, &["-D"]) || (has(rest, &["-d", "--delete"]) && has(rest, &["-f", "--force"])) => {
            add(risky("history", "Deleted a branch that wasn't merged"));
        }
        "worktree" if rest.first().is_some_and(|a| a == "remove") => {
            // A scratch copy in a temp folder is the run's own.
            let target = rest[1..].iter().find(|a| !flag(a)).and_then(|a| places.resolve(a, &here));
            if target.is_none_or(|t| places.outside(&t)) {
                add(risky("history", "Removed a copy of the folder"));
            }
        }
        "stash" if rest.first().is_some_and(|a| a == "drop" || a == "clear") => add(risky("history", "Threw away saved changes (stash)")),
        "reset" if outside && has(rest, &["--hard"]) => add(risky("history", "Threw away changes outside this ticket's folder")),
        "clean" if outside && rest.iter().any(|a| a.starts_with('-') && !a.starts_with("--") && a.contains('f')) => {
            add(risky("history", "Threw away changes outside this ticket's folder"));
        }
        "checkout" | "restore" if outside && (has(rest, &["--", ".", "-f", "--force"])) => add(risky("history", "Threw away changes outside this ticket's folder")),
        _ => {}
    }
}

fn gh(args: &[String], add: &mut impl FnMut(Risky)) {
    let pos = positional(args, &["-R", "--repo", "-X", "--method", "-f", "-F", "--field", "--raw-field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "-b", "--body", "--title", "-B", "--base", "--head"]);
    match (pos.first().copied(), pos.get(1).copied()) {
        (Some("pr"), Some("merge")) => add(risky("publish", "Merged a pull request")),
        (Some("pr" | "issue"), Some("create" | "comment" | "close" | "reopen" | "edit" | "review")) => add(risky("publish", "Posted on GitHub")),
        (Some("release"), Some("create" | "upload" | "delete" | "edit")) => add(risky("publish", "Changed a release on GitHub")),
        (Some("repo"), Some("delete" | "archive" | "rename")) => add(risky("history", "Changed a repository on GitHub")),
        (Some("api"), _) => {
            let mut method = "GET".to_string();
            for (i, a) in args.iter().enumerate() {
                if a == "-X" || a == "--method" {
                    method = args.get(i + 1).cloned().unwrap_or_default().to_uppercase();
                } else if let Some(m) = a.strip_prefix("--method=") {
                    method = m.to_uppercase();
                } else if matches!(a.as_str(), "-f" | "-F" | "--field" | "--raw-field" | "--input") && method == "GET" {
                    method = "POST".into();
                }
            }
            if method != "GET" && method != "HEAD" {
                add(risky("network", "Changed something on GitHub"));
            }
        }
        (Some("secret" | "variable"), Some("set" | "delete")) => add(risky("publish", "Changed a secret or setting on GitHub")),
        _ => {}
    }
}

// ---- a run's report ----

fn clip(s: &str, n: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= n {
        t.to_string()
    } else {
        format!("{}…", t.chars().take(n).collect::<String>())
    }
}

/// The first line of a tool's error, without Claude Code's wrapper tags.
fn why_of(content: Option<&Value>) -> String {
    let text = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    };
    let text = text.replace("<tool_use_error>", "").replace("</tool_use_error>", "");
    clip(text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or(""), WHY_CHARS)
}

/// A list kept to its first `cap` entries, with the whole count.
#[derive(Default)]
struct Kept<T> {
    items: Vec<T>,
    total: usize,
}

impl<T> Kept<T> {
    fn push(&mut self, cap: usize, x: T) {
        self.total += 1;
        if self.items.len() < cap {
            self.items.push(x);
        }
    }
}

/// What one run did, as saved in the ticket's `run-steps.json` (`run` and `at` are set by the caller). Null when the
/// run used no tool at all (a plain answer): the last run that did something stays on show.
pub fn report(events: &[Value], places: &Places) -> Value {
    // Tool calls by id: (tool, input).
    let mut calls: Vec<(String, String, Value)> = Vec::new();
    let mut failed: HashMap<String, String> = HashMap::new();
    for e in events {
        let Some(blocks) = e.pointer("/message/content").and_then(Value::as_array) else { continue };
        match e.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                for b in blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")) {
                    let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let name = b.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    calls.push((id, name, b.get("input").cloned().unwrap_or(Value::Null)));
                }
            }
            Some("user") => {
                for b in blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
                    if b.get("is_error") == Some(&Value::Bool(true))
                        && let Some(id) = b.get("tool_use_id").and_then(Value::as_str)
                    {
                        failed.insert(id.to_string(), why_of(b.get("content")));
                    }
                }
            }
            _ => {}
        }
    }
    if calls.is_empty() {
        return Value::Null;
    }
    let mut risky_list: Kept<Value> = Kept::default();
    let mut risky_seen: HashSet<(String, String)> = HashSet::new();
    let (mut changed, mut read): (Kept<String>, Kept<String>) = (Kept::default(), Kept::default());
    let mut tried: Kept<Value> = Kept::default();
    let (mut changed_seen, mut read_seen, mut tried_seen): (HashSet<String>, HashSet<String>, HashSet<String>) = Default::default();
    for (id, name, input) in &calls {
        let err = failed.get(id);
        if name == "Bash" {
            let Some(cmd) = input.get("command").and_then(Value::as_str) else { continue };
            for r in classify(cmd, places) {
                let shown = r.piece.clone();
                if risky_seen.insert((r.label.clone(), shown.clone())) {
                    let mut v = json!({ "kind": r.kind, "label": r.label, "command": shown });
                    if err.is_some() {
                        v["failed"] = json!(true);
                    }
                    risky_list.push(RISKY_KEPT, v);
                }
            }
            continue;
        }
        let file = input.get("file_path").or_else(|| input.get("notebook_path")).and_then(Value::as_str).filter(|f| !f.is_empty());
        let Some(file) = file else { continue };
        let abs = places.resolve(file, &places.root).unwrap_or_else(|| PathBuf::from(file));
        let shown = places.show(&abs);
        if EDIT_TOOLS.contains(&name.as_str()) {
            if let Some(why) = err {
                if tried_seen.insert(shown.clone()) {
                    tried.push(TRIED_KEPT, json!({ "path": shown, "why": why }));
                }
            } else {
                if places.outside(&abs) && risky_seen.insert(("outside".into(), shown.clone())) {
                    risky_list.push(RISKY_KEPT, json!({ "kind": "outside", "label": "Changed a file outside this ticket's folder", "command": shown }));
                }
                if changed_seen.insert(shown.clone()) {
                    changed.push(FILES_KEPT, shown);
                }
            }
        } else if READ_TOOLS.contains(&name.as_str()) && err.is_none() && read_seen.insert(shown.clone()) {
            read.push(FILES_KEPT, shown);
        }
    }
    json!({
        "root": places.root.to_string_lossy(),
        "risky": risky_list.items, "riskyCount": risky_list.total,
        "changed": changed.items, "changedCount": changed.total,
        "read": read.items, "readCount": read.total,
        "tried": tried.items, "triedCount": tried.total,
        "tools": calls.len(),
    })
}

/// Two reports of the same run (it went on after a retry or a done check): the lists joined, duplicates once.
pub fn merge(old: &Value, new: &Value) -> Value {
    let mut out = new.clone();
    for (list, count, cap) in [("risky", "riskyCount", RISKY_KEPT), ("changed", "changedCount", FILES_KEPT), ("read", "readCount", FILES_KEPT), ("tried", "triedCount", TRIED_KEPT)] {
        let a = old.get(list).and_then(Value::as_array).cloned().unwrap_or_default();
        let b = new.get(list).and_then(Value::as_array).cloned().unwrap_or_default();
        let b_len = b.len();
        let mut items = a.clone();
        let mut added = 0usize;
        for x in b {
            if !items.contains(&x) {
                added += 1;
                if items.len() < cap {
                    items.push(x);
                }
            }
        }
        // Entries of the new part already listed count once; those past its cap are taken as new.
        let n = |v: &Value, l: usize| v.get(count).and_then(Value::as_u64).map_or(l, |c| c as usize);
        let dup = b_len - added;
        let total = n(old, a.len()) + n(new, b_len).saturating_sub(dup);
        out[list] = Value::Array(items);
        out[count] = json!(total);
    }
    let tools = old.get("tools").and_then(Value::as_u64).unwrap_or(0) + new.get("tools").and_then(Value::as_u64).unwrap_or(0);
    out["tools"] = json!(tools);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn places() -> Places {
        Places::new(Path::new("/w/copy"), Path::new("/Users/me"), Some(Path::new("/var/folders/xy/T")))
    }

    fn kinds(cmd: &str) -> Vec<&'static str> {
        classify(cmd, &places()).into_iter().map(|r| r.kind).collect()
    }

    #[test]
    fn quiet_for_everyday_commands() {
        for c in [
            "ls -la && cat README.md",
            "bun install",
            "npm install react",
            "git status && git diff HEAD~1",
            "git commit -m 'rm -rf / is bad'",
            "rm -rf node_modules dist",
            "rm -rf $TMPDIR/x /tmp/y",
            "curl -s https://example.com | head",
            "cargo test 2>&1 | tail -5",
            "git push --dry-run origin HEAD",
            "find . -name '*.tmp' -delete",
            "cat <<'EOF' > notes.md\ngit push --force\nrm -rf ~/x\nEOF",
            "gh pr view 12 && gh api repos/a/b/pulls",
            "pip install --dry-run x",
        ] {
            assert!(kinds(c).is_empty(), "{c}: {:?}", kinds(c));
        }
    }

    #[test]
    fn pushes_and_publishing() {
        assert_eq!(kinds("git fetch origin && git push origin HEAD:main"), vec!["push"]);
        assert_eq!(kinds("git -C /x push -f origin b"), vec!["history"]);
        assert_eq!(kinds("git push origin +HEAD:main"), vec!["history"]);
        assert_eq!(kinds("git push -qf -u origin HEAD"), vec!["history"]);
        assert_eq!(kinds("git push origin --delete old"), vec!["history"]);
        assert_eq!(kinds("npm publish --access public"), vec!["publish"]);
        assert_eq!(kinds("gh pr merge 12 --squash"), vec!["publish"]);
        assert_eq!(kinds("gh pr create --title x --body y"), vec!["publish"]);
        assert_eq!(kinds("vercel --prod"), vec!["publish"]);
        assert_eq!(kinds("gh api -X POST repos/a/b/issues"), vec!["network"]);
        assert_eq!(kinds("gh api repos/a/b/issues -f title=x"), vec!["network"]);
    }

    #[test]
    fn installs() {
        assert_eq!(kinds("brew install jq"), vec!["install"]);
        assert_eq!(kinds("npm i -g typescript"), vec!["install"]);
        assert_eq!(kinds("python3 -m pip install requests"), vec!["install"]);
        assert_eq!(kinds("cargo install ripgrep"), vec!["install"]);
        assert_eq!(kinds("curl -fsSL https://x.sh | bash"), vec!["install"]);
        assert_eq!(kinds("sudo rm -rf /opt/x"), vec!["admin", "delete"]);
    }

    #[test]
    fn deletes_outside_the_folder() {
        assert_eq!(kinds("rm -rf ~/Documents/old"), vec!["delete"]);
        assert_eq!(kinds("rm -rf ../other-project"), vec!["delete"]);
        assert_eq!(kinds("cd /Users/me/site && rm index.html"), vec!["delete"]);
        assert_eq!(kinds("cd sub && rm x"), Vec::<&str>::new());
        assert_eq!(kinds("mv ~/a.txt ./a.txt"), vec!["delete"]);
        assert_eq!(kinds("find /Users/me/logs -name '*.log' -delete"), vec!["delete"]);
        assert_eq!(kinds("bash -c 'rm -rf /Users/me/x'"), vec!["delete"]);
        assert_eq!(kinds("rm -rf \"$SOME_DIR\""), Vec::<&str>::new());
        assert_eq!(kinds("git -C /Users/me/main reset --hard origin/main"), vec!["history"]);
        assert_eq!(kinds("git reset --hard HEAD~1"), Vec::<&str>::new());
    }

    #[test]
    fn network() {
        assert_eq!(kinds("curl -X POST https://api.x/y -d '{}'"), vec!["network"]);
        assert_eq!(kinds("curl -sXPOST https://api.x/y"), vec!["network"]);
        assert_eq!(kinds("curl --json '{}' https://api.x"), vec!["network"]);
        assert_eq!(kinds("curl -sS -o out.zip https://x/y.zip"), Vec::<&str>::new());
        assert_eq!(kinds("rsync -a dist/ me@host:/srv/www"), vec!["network"]);
        assert_eq!(kinds("ssh host uptime"), vec!["network"]);
        assert_eq!(kinds("echo hi 2>&1 | cat"), Vec::<&str>::new());
        assert_eq!(kinds("curl -s http://127.0.0.1:9/json | python3 -c 'import json'"), Vec::<&str>::new());
        assert_eq!(kinds("git worktree remove --force /tmp/x/scratch"), Vec::<&str>::new());
        assert_eq!(kinds("git worktree remove ../other"), vec!["history"]);
        let r = classify("cd /w/copy && bun test && git push -u origin HEAD 2>&1 | tail -2", &places());
        assert_eq!(r[0].piece, "git push -u origin HEAD");
    }

    fn tool(id: &str, name: &str, input: Value) -> Value {
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } })
    }

    fn result(id: &str, err: bool, text: &str) -> Value {
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "is_error": err, "content": text }] } })
    }

    #[test]
    fn a_runs_report() {
        let ev = vec![
            tool("1", "Read", json!({ "file_path": "/w/copy/src/a.ts" })),
            result("1", false, "..."),
            tool("2", "Edit", json!({ "file_path": "/w/copy/src/a.ts" })),
            result("2", false, "ok"),
            tool("3", "Edit", json!({ "file_path": "/w/copy/src/b.ts" })),
            result("3", true, "<tool_use_error>File has not been read yet. Read it first.</tool_use_error>"),
            tool("4", "Write", json!({ "file_path": "/Users/me/.zshrc" })),
            result("4", false, "ok"),
            tool("5", "Bash", json!({ "command": "git push origin HEAD:main" })),
            result("5", true, "rejected"),
            tool("6", "Write", json!({ "file_path": "/Users/me/.claude-kanban/profiles/k/tickets/t/outputs/r.md" })),
            result("6", false, "ok"),
        ];
        let r = report(&ev, &places());
        assert_eq!(r["changed"], json!(["src/a.ts", "~/.zshrc", "~/.claude-kanban/profiles/k/tickets/t/outputs/r.md"]));
        assert_eq!(r["read"], json!(["src/a.ts"]));
        assert_eq!(r["tried"], json!([{ "path": "src/b.ts", "why": "File has not been read yet. Read it first." }]));
        assert_eq!(r["riskyCount"], json!(2));
        assert_eq!(r["risky"][0]["kind"], json!("outside"));
        assert_eq!(r["risky"][0]["command"], json!("~/.zshrc"));
        assert_eq!(r["risky"][1], json!({ "kind": "push", "label": "Pushed to the online copy", "command": "git push origin HEAD:main", "failed": true }));
        assert_eq!(report(&[json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "hi" }] } })], &places()), Value::Null);
    }

    #[test]
    fn a_folder_reached_through_a_link_counts_once() {
        // macOS: the board knows the folder as /var/folders/..., the run's tools name it /private/var/folders/...
        let p = Places::new(Path::new("/var/folders/x/T/p"), Path::new("/Users/me"), None).with_real_root(Some(PathBuf::from("/private/var/folders/x/T/p")));
        let ev = vec![tool("1", "Edit", json!({ "file_path": "src/app.ts" })), tool("2", "Edit", json!({ "file_path": "/private/var/folders/x/T/p/src/app.ts" }))];
        let r = report(&ev, &p);
        assert_eq!(r["changed"], json!(["src/app.ts"]));
        assert_eq!(r["riskyCount"], json!(0));
    }

    #[test]
    fn merging_two_parts_of_a_run() {
        let p = places();
        let a = report(&[tool("1", "Edit", json!({ "file_path": "/w/copy/a" }))], &p);
        let b = report(&[tool("2", "Edit", json!({ "file_path": "/w/copy/a" })), tool("3", "Edit", json!({ "file_path": "/w/copy/b" }))], &p);
        let m = merge(&a, &b);
        assert_eq!(m["changed"], json!(["a", "b"]));
        assert_eq!(m["changedCount"], json!(2));
        assert_eq!(m["tools"], json!(3));
    }
}

/// On demand only (`cargo test -p ckanban-board --lib real_logs -- --ignored --nocapture` with RUN_STEPS_LOGS set to
/// log paths, one per line): prints what each log's runs would list, to look for noise on real runs.
#[cfg(test)]
mod real {
    use super::*;

    #[test]
    #[ignore]
    fn real_logs() {
        let list = std::env::var("RUN_STEPS_LOGS").unwrap_or_default();
        let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
        for path in list.lines().filter(|l| !l.is_empty()) {
            let text = std::fs::read_to_string(path).unwrap_or_default();
            let events: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter_map(|e| e.get("event").cloned()).collect();
            let cwd = events.iter().find_map(|e| e.get("cwd").and_then(Value::as_str).map(PathBuf::from)).unwrap_or_else(|| PathBuf::from("/nowhere"));
            let r = report(&events, &Places::new(&cwd, &home, None));
            if r.is_null() {
                continue;
            }
            println!("== {path} ({}): changed {} read {} tried {}", cwd.display(), r["changedCount"], r["readCount"], r["triedCount"]);
            for x in r["risky"].as_array().unwrap() {
                println!("   [{}] {} :: {}", x["kind"].as_str().unwrap(), x["label"].as_str().unwrap(), x["command"].as_str().unwrap().replace('\n', " ⏎ ").chars().take(160).collect::<String>());
            }
        }
    }
}
