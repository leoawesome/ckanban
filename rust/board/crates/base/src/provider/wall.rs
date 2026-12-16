//! The wall around a chat guest whose AI has no sandbox of its own that closes the board (Gemini and Grok): the agent
//! starts under the Mac's `sandbox-exec`, and everything it starts stays inside, also a program that detaches itself.
//!
//! - Writes: only the temp folders, the agent's own folder (not its programs, settings or hooks) and, unless the guest
//!   only reads, the run's folder, never the board's data folder nor anything in a `.git`: git runs programs its
//!   settings name, so a change there would have the board's own next `git status` run the guest's program outside.
//! - Reading: everything but what `guest::hidden` names (other tickets, chats). The agent's own conversations and sign-in
//!   only its own programs read (`Own::private`), and those of other tickets not even they (`Own::others`).
//! - Network: only the agent's own programs, never to the board's ports. The board's tool server reaches one port, the
//!   guest port (`Ports::guest`), where the daemon takes only requests with an Ask pass. A command has no network at
//!   all, so `curl` in a guest's shell reaches neither the internet nor the board.
//! - No way to have another program do it: no new launchd job, no opening apps, no Apple events, no cron.
//!
//! What it can't stop: a command that starts the agent's own program (Grok's comes with a Node) uses the internet through
//! it and reads what the agent may of its own folder, though never the board; a conversation another ticket's Gemini starts
//! while this guest works is not closed to Gemini itself (agy refuses such a file by a rule of its own); an agent that is a script shares its interpreter with the guest's commands, so there
//! only the board's ports are closed. Without `/usr/bin/sandbox-exec` (Linux) there is no wall, and the other layers of `guest.rs` hold.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::guest::Hidden;

/// The Mac's program that starts another one inside a profile.
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// The board's ports, told once at the daemon's start (`set_ports`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ports {
    /// Closed to everything in the wall: the board's, the phone's and Cloudflare's.
    pub closed: Vec<u16>,
    /// Where the board's tool server calls; only requests with an Ask pass are answered there.
    pub guest: u16,
}

static PORTS: OnceLock<Ports> = OnceLock::new();

pub fn set_ports(p: Ports) {
    let _ = PORTS.set(p);
}

pub fn ports() -> Option<&'static Ports> {
    PORTS.get()
}

/// What an agent needs of its own (`Dialect::own`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Own {
    /// Folders it writes: conversations, sign-in, caches.
    pub write: Vec<PathBuf>,
    /// Inside those, what a guest may not change because later runs would use it: programs, settings, hooks.
    pub keep: Vec<PathBuf>,
    /// Its own conversations and sign-in, which only its own programs read and write, never a command.
    pub private: Vec<PathBuf>,
    /// The same, as regular expressions of the whole path (a file it replaces through one with another name).
    pub private_files: Vec<String>,
    /// Conversations of other tickets in there, as regular expressions of the whole path: closed to the agent too.
    pub others: Vec<String>,
    /// What its run needs in its environment.
    pub env: Vec<(String, String)>,
    /// Programs it starts itself that use the internet for it: a folder and a regular expression for the rest of the path.
    pub programs: Vec<(PathBuf, &'static str)>,
}

pub struct Wall {
    /// The agent's program as it is started.
    pub program: PathBuf,
    pub own: Own,
    /// The run's folder.
    pub folder: PathBuf,
    pub read_only: bool,
    /// The program of the board's tool server.
    pub tools: Option<PathBuf>,
    /// The board's data folder.
    pub data: PathBuf,
    /// What nothing in the wall reads.
    pub hidden: Hidden,
}

/// The path as the kernel sees it (links followed), also for one that doesn't exist yet.
pub fn real(p: &Path) -> PathBuf {
    if let Ok(r) = std::fs::canonicalize(p) {
        return r;
    }
    match (p.parent(), p.file_name()) {
        (Some(d), Some(n)) if !d.as_os_str().is_empty() => real(d).join(n),
        _ => p.to_path_buf(),
    }
}

/// `p` as the start of a regular expression.
pub fn escaped(p: &Path) -> String {
    p.to_string_lossy().chars().flat_map(|c| ".^$*+?()[]{}|\\\"".contains(c).then_some('\\').into_iter().chain([c])).collect()
}

fn quoted(p: &Path) -> String {
    format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""))
}

/// The file starts with `#!`: the process that runs is its interpreter.
fn is_script(p: &Path) -> bool {
    use std::io::Read;
    let mut b = [0u8; 2];
    std::fs::File::open(p).and_then(|mut f| f.read_exact(&mut b)).is_ok() && &b == b"#!"
}

impl Wall {
    /// The profile's text (later rules win). Blocking: a few stats.
    pub fn profile(&self, ports: &Ports) -> String {
        let program = real(&self.program);
        let folder = real(&self.folder);
        let data = real(&self.data);
        let mut p = String::from("(version 1)\n(allow default)\n");
        let mut rule = |s: String| {
            p.push_str(&s);
            p.push('\n');
        };
        let sub = |x: &Path| format!("(subpath {})", quoted(&real(x)));

        rule("(deny file-write*)".into());
        rule("(allow file-write* (subpath \"/dev\") (subpath \"/private/tmp\") (subpath \"/private/var/tmp\") (subpath \"/private/var/folders\"))".into());
        for d in &self.own.write {
            rule(format!("(allow file-write* {})", sub(d)));
        }
        for d in &self.own.keep {
            rule(format!("(deny file-write* {})", sub(d)));
        }
        rule(format!("(deny file-write* (subpath {}))", quoted(&data)));
        for d in self.own.write.iter().filter(|d| real(d).starts_with(&data)) {
            rule(format!("(allow file-write* {})", sub(d)));
        }
        rule(format!("({} file-write* (subpath {}))", if self.read_only { "deny" } else { "allow" }, quoted(&folder)));
        // Also the `.git` of a repository inside it (git looks into those too), and one that isn't there yet.
        rule(format!("(deny file-write* (regex #\"^{}/(.*/)?\\.git(/.*)?$\"))", escaped(&folder)));
        rule(format!("(deny file-write* (literal {}))", quoted(&program)));
        let tools = self.tools.as_deref().map(real);
        if let Some(t) = &tools {
            rule(format!("(deny file-write* (literal {}))", quoted(t)));
        }

        let script = is_script(&program);
        // The agent's own programs, as filters.
        let mut programs = vec![format!("(process-path {})", quoted(&program))];
        programs.extend(self.own.programs.iter().map(|(dir, rest)| format!("(process-path-regex #\"^{}/{rest}$\")", escaped(&real(dir)))));

        // Reading: the content only, so paths through these folders still resolve.
        for d in &self.hidden.deny {
            rule(format!("(deny file-read-data {})", sub(d)));
        }
        for d in &self.hidden.allow {
            rule(format!("(allow file-read-data {})", sub(d)));
        }
        let private = self.own.private.iter().map(|d| sub(d)).chain(self.own.private_files.iter().map(|r| format!("(regex #\"{r}\")")));
        for f in private {
            if script {
                rule(format!("(allow file-read-data file-write* {f})"));
                continue;
            }
            rule(format!("(deny file-read-data file-write* {f})"));
            for p in &programs {
                rule(format!("(allow file-read-data file-write* (require-all {p} {f}))"));
            }
        }
        for r in &self.own.others {
            rule(format!("(deny file-read-data file-write* (regex #\"{r}\"))"));
        }
        if let Some(t) = &tools {
            rule(format!("(allow file-read-data (literal {}))", quoted(t)));
            rule(format!("(allow file-read-data (require-all (process-path {}) (literal {})))", quoted(t), quoted(&data.join("config.json"))));
        }

        if !script {
            rule("(deny network-outbound)".into());
            for p in &programs {
                rule(format!("(allow network-outbound {p})"));
            }
        }
        for port in &ports.closed {
            rule(format!("(deny network-outbound (remote tcp \"localhost:{port}\"))"));
        }
        if let Some(t) = &tools {
            rule(format!("(allow network-outbound (require-all (process-path {}) (remote tcp \"localhost:{}\")))", quoted(t), ports.guest));
        }

        rule("(deny job-creation)\n(deny lsopen)\n(deny appleevent-send)".into());
        rule("(deny process-exec (literal \"/bin/launchctl\") (literal \"/usr/bin/crontab\") (literal \"/usr/bin/at\"))".into());
        p
    }

    /// The program and arguments that start the agent inside the wall: None where there is no `sandbox-exec` or the
    /// daemon told no ports (a test of one crate). Blocking.
    pub fn command(&self, args: &[String]) -> Option<(String, Vec<String>)> {
        let ports = ports()?;
        if !Path::new(SANDBOX_EXEC).is_file() {
            return None;
        }
        let mut a = vec!["-p".to_string(), self.profile(ports), self.program.to_string_lossy().into_owned()];
        a.extend(args.iter().cloned());
        Some((SANDBOX_EXEC.to_string(), a))
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::process::{Command, Output};

    struct Place {
        _dir: tempfile::TempDir,
        root: PathBuf,
    }

    /// Under the home folder: the temp folders are writable for a guest.
    fn place() -> Place {
        let dir = tempfile::Builder::new().prefix(".ck-wall-test").tempdir_in(std::env::var("HOME").unwrap()).unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        for d in ["work/.git/refs", "work/sub/.git", "work/new", "agent/bin", "data", "other"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        Place { _dir: dir, root }
    }

    fn wall(r: &Path, read_only: bool) -> Wall {
        Wall {
            program: "/usr/bin/nc".into(),
            own: Own { write: vec![r.join("agent")], keep: vec![r.join("agent/bin")], programs: vec![("/bin".into(), "zs[a-z]")], ..Default::default() },
            folder: r.join("work"),
            read_only,
            tools: Some("/usr/bin/curl".into()),
            data: r.join("data"),
            hidden: Default::default(),
        }
    }

    fn inside(w: &Wall, ports: &Ports, argv: &[&str]) -> Output {
        Command::new(SANDBOX_EXEC).args(["-p", &w.profile(ports)]).args(argv).output().unwrap()
    }

    fn sh(w: &Wall, ports: &Ports, script: &str) -> bool {
        inside(w, ports, &["/bin/sh", "-c", script]).status.success()
    }

    #[test]
    fn writes_stay_in_the_folder_and_the_agents_own() {
        let p = place();
        let r = &p.root;
        let ports = Ports { closed: vec![1], guest: 2 };
        let w = wall(r, false);
        let touch = |w: &Wall, f: &str| sh(w, &ports, &format!("echo x > '{}'", r.join(f).display()));
        assert!(touch(&w, "work/a.txt"));
        assert!(touch(&w, "agent/session.json"));
        assert!(touch(&w, "work/.gitignore"));
        for f in ["other/a", "data/tickets.json", "agent/bin/agent", "work/.git/HEAD", "work/.git/refs/main", "work/.git/hooks", "work/.git/commondir", "work/.git/index", "work/sub/.git/config"] {
            assert!(!touch(&w, f), "{f} was written");
        }
        assert!(!sh(&w, &ports, &format!("mkdir '{}'", r.join("work/new/.git").display())), "a new history folder");
        assert!(!sh(&w, &ports, &format!("mv '{0}/.git' '{0}/git2'", r.join("work").display())), "the history folder was moved away");
        let ro = wall(r, true);
        assert!(!touch(&ro, "work/b.txt"));
        assert!(touch(&ro, "agent/session2.json"));
        assert!(sh(&ro, &ports, &format!("cat '{}'", r.join("work/a.txt").display())), "reading is fine");
        assert!(!sh(&w, &ports, "/bin/launchctl list"), "no launchd");
    }

    /// `nc` can't print a file: here `cat` plays the agent, and `head` a guest's command.
    #[test]
    fn other_tickets_and_chats_are_closed() {
        let p = place();
        let r = &p.root;
        for (f, text) in [("data/t_1/ticket", "own"), ("data/t_2/ticket", "other"), ("data/config.json", "{}"), ("agent/chats/aaaaaaaa-1", "old"), ("agent/chats/bbbbbbbb-1", "mine"), ("work/a", "a")] {
            std::fs::create_dir_all(r.join(f).parent().unwrap()).unwrap();
            std::fs::write(r.join(f), text).unwrap();
        }
        let ports = Ports { closed: vec![1], guest: 2 };
        let mut w = wall(r, false);
        w.program = "/bin/cat".into();
        w.hidden = Hidden { deny: vec![r.join("data")], allow: vec![r.join("data/t_1")] };
        w.own.private = vec![r.join("agent/chats")];
        w.own.others = vec![format!("^{}/(aaaaaaaa)", escaped(&r.join("agent/chats")))];
        let read = |program: &[&str], f: &str| inside(&w, &ports, &[program, &[r.join(f).to_str().unwrap()]].concat()).status.success();
        for program in [&["/bin/cat"][..], &["/usr/bin/head", "-1"], &["/bin/sh", "-c", "head -1 \"$0\""]] {
            assert!(read(program, "data/t_1/ticket"), "its own ticket: {program:?}");
            assert!(read(program, "work/a"));
            for f in ["data/t_2/ticket", "data/config.json", "agent/chats/aaaaaaaa-1"] {
                assert!(!read(program, f), "{f} was read by {program:?}");
            }
            assert_eq!(read(program, "agent/chats/bbbbbbbb-1"), program == ["/bin/cat"], "its own chat only by the agent: {program:?}");
        }
        assert!(!sh(&w, &ports, &format!("ls '{}' | grep .", r.join("data/t_2").display())), "nor listed");
        assert!(!sh(&w, &ports, &format!("echo x > '{}'", r.join("agent/chats/bbbbbbbb-1").display())), "a command changed its chat");
    }

    /// `nc` plays the agent, `zsh` a program the agent starts for itself, `curl` the board's tool server, `bash` (its /dev/tcp) a guest's command.
    #[test]
    fn only_the_agent_has_the_network_and_nobody_the_board() {
        let p = place();
        let listen = || TcpListener::bind("127.0.0.1:0").unwrap();
        let (board, guest, other) = (listen(), listen(), listen());
        let port = |l: &TcpListener| l.local_addr().unwrap().port();
        let ports = Ports { closed: vec![port(&board)], guest: port(&guest) };
        for read_only in [false, true] {
            let w = wall(&p.root, read_only);
            let agent = |port: u16| inside(&w, &ports, &["/usr/bin/nc", "-z", "-w", "2", "127.0.0.1", &port.to_string()]).status.success();
            assert!(agent(port(&other)), "the agent has its network");
            assert!(!agent(port(&board)), "but not the board");
            let helper = |port: u16| inside(&w, &ports, &["/bin/zsh", "-fc", &format!("zmodload zsh/net/tcp && ztcp 127.0.0.1 {port}")]).status.success();
            assert!(helper(port(&other)), "the agent's own helper too");
            assert!(!helper(port(&board)));
            let command = |port: u16| sh(&w, &ports, &format!("/bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/{port}'"));
            assert!(!command(port(&other)));
            assert!(!command(port(&board)));
            assert!(!command(port(&guest)));
            // curl ends with 7 when it can't connect; a connection nobody answers ends with 28 (too slow).
            let tools = |port: u16| inside(&w, &ports, &["/usr/bin/curl", "-s", "-m", "1", &format!("http://127.0.0.1:{port}/")]).status.code();
            assert_eq!(tools(port(&guest)), Some(28), "the board's tools reach the guest port");
            assert_eq!(tools(port(&board)), Some(7));
            assert_eq!(tools(port(&other)), Some(7));
        }
    }

    /// The whole point of the wall over a look at the process tree: a program that detached itself is still inside.
    #[test]
    fn a_detached_program_is_still_inside() {
        let p = place();
        let board = TcpListener::bind("127.0.0.1:0").unwrap();
        board.set_nonblocking(true).unwrap();
        let ports = Ports { closed: vec![board.local_addr().unwrap().port()], guest: 1 };
        let w = wall(&p.root, false);
        let out = p.root.join("work/out");
        let script = format!("(/usr/bin/nohup /bin/sh -c '/usr/bin/curl -s -m 2 http://127.0.0.1:{}/; echo $? > {}' >/dev/null 2>&1 &) ", ports.closed[0], out.display());
        assert!(sh(&w, &ports, &script));
        let code = (0..100).find_map(|_| {
            std::thread::sleep(std::time::Duration::from_millis(50));
            std::fs::read_to_string(&out).ok().filter(|s| !s.trim().is_empty())
        });
        assert_eq!(code.as_deref().map(str::trim), Some("7"));
        assert!(board.accept().is_err(), "nothing reached the board");
    }
}
