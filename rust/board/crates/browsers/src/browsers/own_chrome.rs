//! The board's own copy of Google Chrome ("Board Chrome"), which board browsers run from.
//!
//! macOS treats every process of `Google Chrome.app` as one app. When the user's own Chrome is closed and they click
//! Chrome in the Dock, macOS finds a board browser "already running", wakes it instead of starting Chrome, and the user
//! gets no window. A copy with its own app id is a different app to macOS, so the Dock icon always means the user's
//! Chrome.
//!
//! The copy is an APFS clone (`cp -c`: nearly no disk space) of the installed Chrome, with its own app id and no
//! Google update keys (Google's updater must not touch it), signed again for this Mac only. One folder per Chrome
//! version under `<data>/browser-chrome/`, so a Chrome update gives a new copy while running browsers keep the old
//! one; old copies no running process uses are deleted. Runs on the blocking pool: the first copy takes a few seconds.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;

use regex::Regex;

/// Under the data folder.
pub const COPY_DIR: &str = "browser-chrome";
pub const APP_NAME: &str = "Board Chrome.app";
const APP_ID: &str = "com.ckanban.board-chrome";
const DISPLAY_NAME: &str = "Board Chrome";
/// Written last: a copy without it was cut short and is made again.
const READY: &str = ".ready";

static MAKING: std::sync::Mutex<()> = std::sync::Mutex::new(());
static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<key>CFBundleShortVersionString</key>\s*<string>([0-9][0-9.]*)</string>").unwrap());

/// The `.app` folder a Chrome binary sits in (`…/Google Chrome.app/Contents/MacOS/Google Chrome`), or None for a bare
/// binary (tests' stub).
pub fn app_of(bin: &Path) -> Option<PathBuf> {
    let app = bin.parent()?.parent()?.parent()?;
    let macos = bin.parent()?.file_name()? == "MacOS" && bin.parent()?.parent()?.file_name()? == "Contents";
    (macos && app.extension().is_some_and(|e| e == "app")).then(|| app.to_path_buf())
}

/// "158.0.8127.108" from an app's Info.plist.
pub fn version_of(app: &Path) -> Option<String> {
    let text = std::fs::read_to_string(app.join("Contents/Info.plist")).ok()?;
    VERSION_RE.captures(&text).map(|c| c[1].to_string())
}

/// True when a process command line runs from the board's copy.
pub fn runs_copy(cmd: &str) -> bool {
    cmd.contains(&format!("/{COPY_DIR}/")) && cmd.contains(&format!("/{APP_NAME}/"))
}

fn run(argv: &[&str]) -> Result<(), String> {
    let out = Command::new(argv[0]).args(&argv[1..]).stdin(std::process::Stdio::null()).output().map_err(|e| format!("{}: {e}", argv[0]))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(format!("{} failed: {}", argv[0], err.lines().last().unwrap_or("").trim()))
}

/// The copy's binary for this Chrome binary, made first if needed. Blocking. `bin` must sit in a `.app`.
pub fn ensure(data_root: &Path, bin: &Path) -> Result<PathBuf, String> {
    // One copy at a time: browsers starting together would otherwise build into the same folder.
    let _one = MAKING.lock().unwrap_or_else(|e| e.into_inner());
    let src = app_of(bin).ok_or("Chrome isn't inside an app folder")?;
    let version = version_of(&src).ok_or("Chrome's version is unreadable")?;
    let root = data_root.join(COPY_DIR);
    let dir = root.join(&version);
    let exe = dir.join(APP_NAME).join("Contents/MacOS").join(bin.file_name().ok_or("no binary name")?);
    if dir.join(READY).exists() && exe.exists() {
        return Ok(exe);
    }
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    // Built aside, then moved in, so a copy cut short is never used.
    let tmp = root.join(format!(".making-{version}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let made = (|| {
        let app = tmp.join(APP_NAME);
        let (src_s, app_s) = (src.to_string_lossy().to_string(), app.to_string_lossy().to_string());
        run(&["/bin/cp", "-c", "-R", &src_s, &app_s])?;
        let plist = app.join("Contents/Info.plist").to_string_lossy().to_string();
        run(&["/usr/bin/plutil", "-replace", "CFBundleIdentifier", "-string", APP_ID, &plist])?;
        run(&["/usr/bin/plutil", "-replace", "CFBundleName", "-string", DISPLAY_NAME, &plist])?;
        run(&["/usr/bin/plutil", "-replace", "CFBundleDisplayName", "-string", DISPLAY_NAME, &plist])?;
        for key in ["KSProductID", "KSUpdateURL", "KSChannelID"] {
            let _ = run(&["/usr/bin/plutil", "-remove", key, &plist]);
        }
        run(&["/usr/bin/codesign", "--force", "--deep", "--sign", "-", &app_s])?;
        std::fs::write(tmp.join(READY), &version).map_err(|e| e.to_string())
    })();
    if let Err(e) = made {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir).map_err(|e| e.to_string())?;
    prune(&root, &version);
    Ok(exe)
}

/// Deletes copies of other versions that no running process uses (one `ps`; a handful of folders at most).
fn prune(root: &Path, keep: &str) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    let ps = Command::new("/bin/ps").args(["-axww", "-o", "command="]).output().map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
    if ps.is_empty() {
        return;
    }
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name == keep || (name.starts_with(".making-") && name.ends_with(&format!("-{}", std::process::id()))) {
            continue;
        }
        let path = e.path();
        if !ps.contains(&format!("{}/", path.to_string_lossy())) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// Hidden Chromes left behind by a run's own script (a screenshot tool that started Google Chrome itself, then died
/// before closing it): pids from `ps -axww -o pid=,ppid=,command=`. Only Google Chrome's own app (never the board's
/// copy, never a Chrome with a window), whose parent is gone (ppid 1) and whose profile is a temp folder. Like a board
/// browser before the copy, macOS takes such a Chrome for the user's and the Dock's Chrome icon opens no window.
pub fn strays(ps: &str) -> Vec<u32> {
    const TEMP: [&str; 4] = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];
    ps.lines()
        .filter_map(|l| {
            let (pid, rest) = l.trim_start().split_once(char::is_whitespace)?;
            let (ppid, cmd) = rest.trim_start().split_once(char::is_whitespace)?;
            let (pid, ppid, cmd): (u32, u32, &str) = (pid.parse().ok()?, ppid.parse().ok()?, cmd.trim_start());
            let ours = cmd.starts_with("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome ") && !runs_copy(cmd);
            let temp = cmd.split(" --user-data-dir=").nth(1).is_some_and(|d| TEMP.iter().any(|t| d.starts_with(t)));
            (ppid == 1 && ours && cmd.contains(" --headless") && temp).then_some(pid)
        })
        .collect()
}

/// How often `close_strays` looks: a stray only breaks the Dock icon, so a few minutes' wait is fine.
pub const STRAYS_EVERY: std::time::Duration = std::time::Duration::from_secs(5 * 60);
static STRAYS_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// Closes `strays` (one `ps`), at most every `STRAYS_EVERY`. Blocking; macOS only.
pub fn close_strays() -> Vec<u32> {
    {
        let mut at = STRAYS_AT.lock().unwrap_or_else(|e| e.into_inner());
        if at.is_some_and(|t| t.elapsed() < STRAYS_EVERY) {
            return Vec::new();
        }
        *at = Some(std::time::Instant::now());
    }
    let ps = Command::new("/bin/ps").args(["-axww", "-o", "pid=,ppid=,command="]).output().map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
    let pids = strays(&ps);
    for pid in &pids {
        let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
    }
    pids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_of_finds_the_bundle() {
        let bin = Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        assert_eq!(app_of(bin), Some(PathBuf::from("/Applications/Google Chrome.app")));
        assert_eq!(app_of(Path::new("/stub/chrome")), None);
        assert_eq!(app_of(Path::new("/a/b/c/chrome")), None);
    }

    #[test]
    fn runs_copy_matches_only_the_copy() {
        assert!(runs_copy("/Users/x/.claude-kanban/browser-chrome/158.0.1/Board Chrome.app/Contents/MacOS/Google Chrome --headless=new"));
        assert!(!runs_copy("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new"));
    }

    #[test]
    fn strays_are_only_orphaned_hidden_temp_chromes() {
        let c = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        let ps = format!(
            "  10     1 {c} --headless=new --remote-debugging-port=9504 --user-data-dir=/tmp/x/chrome-a --no-first-run about:blank\n\
               11   500 {c} --headless=new --user-data-dir=/tmp/x/chrome-b\n\
               12     1 {c} --user-data-dir=/tmp/x/chrome-c\n\
               13     1 {c}\n\
               14     1 {c} --headless=new --user-data-dir=/Users/x/.claude-kanban/browsers/p\n\
               15     1 /Users/x/.claude-kanban/browser-chrome/1/Board Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/tmp/y\n\
               16     1 {c} --headless --user-data-dir=/private/var/folders/ab/T/p\n"
        );
        assert_eq!(strays(&ps), vec![10, 16]);
    }

    #[test]
    fn version_reads_the_plist() {
        let d = std::env::temp_dir().join(format!("own-chrome-{}", std::process::id()));
        std::fs::create_dir_all(d.join("X.app/Contents")).unwrap();
        std::fs::write(d.join("X.app/Contents/Info.plist"), "<key>CFBundleShortVersionString</key>\n\t<string>158.0.8127.108</string>").unwrap();
        assert_eq!(version_of(&d.join("X.app")).as_deref(), Some("158.0.8127.108"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
