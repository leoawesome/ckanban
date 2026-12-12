//! Every process's command line, read inside the daemon (macOS), so the terminal watcher's poll doesn't start `ps`.
//!
//! `ps -axo args=` cost about 60 to 110 ms of CPU per run on a Mac with ~900 processes (starting the program, then
//! a task-info call per process); the terminal watcher ran it every 3 seconds. Here one `proc_listallpids` and one
//! `sysctl(KERN_PROCARGS2)` per process give the same `argv` joined by spaces that `ps` prints in `args`. Processes
//! of other users can't be read without root (`ps` shows only their short name then), and their sysctl fails at
//! once, so they are skipped: a terminal the user has open is always one of their own processes.
//!
//! Blocking (a syscall per process): call it on the blocking pool. `None` when the list can't be read (another
//! system, or the call failed): the caller falls back to `ps`.

/// Command lines (argv joined by single spaces, as `ps -o args` shows them) of every process this user can read whose
/// arguments contain one of `needles` (checked on the raw bytes, so other processes cost no copy) and that `keep`
/// accepts. An empty `needles` keeps every line `keep` accepts.
#[cfg(target_os = "macos")]
pub fn command_lines(needles: &[&str], keep: impl Fn(&str) -> bool) -> Option<Vec<String>> {
    let pids = all_pids()?;
    let mut buf: Vec<u8> = vec![0; arg_max()];
    let mut line = String::new();
    let mut out = Vec::new();
    for pid in pids {
        if pid <= 0 {
            continue;
        }
        let Some(n) = procargs(pid, &mut buf) else { continue };
        let Some((argc, args)) = argv_bytes(&buf[..n]) else { continue };
        if !needles.is_empty() && !needles.iter().any(|w| contains(args, w.as_bytes())) {
            continue;
        }
        join_argv(argc, args, &mut line);
        if !line.is_empty() && keep(&line) {
            out.push(line.clone());
        }
    }
    Some(out)
}

#[cfg(not(target_os = "macos"))]
pub fn command_lines(_needles: &[&str], _keep: impl Fn(&str) -> bool) -> Option<Vec<String>> {
    None
}

#[cfg(target_os = "macos")]
fn all_pids() -> Option<Vec<libc::pid_t>> {
    // SAFETY: a null buffer asks for the number of processes; the second call fills at most `cap` pids.
    let n = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if n <= 0 {
        return None;
    }
    // Room for processes started between the two calls.
    let cap = n as usize + 64;
    let mut pids: Vec<libc::pid_t> = vec![0; cap];
    let size = (cap * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
    if got <= 0 {
        return None;
    }
    pids.truncate((got as usize).min(cap));
    Some(pids)
}

/// `kern.argmax`: the most bytes a process's arguments and environment can take (1 MiB on current macOS).
#[cfg(target_os = "macos")]
fn arg_max() -> usize {
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    let mut v: libc::c_int = 0;
    let mut len = std::mem::size_of::<libc::c_int>();
    // SAFETY: `v` is a c_int and `len` its size.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 2, (&mut v as *mut libc::c_int).cast(), &mut len, std::ptr::null_mut(), 0) };
    if r == 0 && v > 0 { v as usize } else { 1 << 20 }
}

/// The raw `KERN_PROCARGS2` bytes of `pid` into `buf`; how many were written.
#[cfg(target_os = "macos")]
fn procargs(pid: libc::pid_t, buf: &mut [u8]) -> Option<usize> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut len = buf.len();
    // SAFETY: the kernel writes at most `len` bytes into `buf`.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    (r == 0).then_some(len.min(buf.len()))
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && hay.windows(needle.len()).any(|w| w == needle)
}

/// The argv part of a `KERN_PROCARGS2` block: `argc` (a C int), the executable's path, NUL padding, then `argc`
/// NUL-ended strings, then the environment (left out). `None` when it doesn't parse.
fn argv_bytes(raw: &[u8]) -> Option<(usize, &[u8])> {
    let w = std::mem::size_of::<i32>();
    let argc = i32::from_ne_bytes(raw.get(..w)?.try_into().ok()?);
    if argc <= 0 {
        return None;
    }
    let rest = &raw[w..];
    // Skip the executable's path, then the NULs after it.
    let mut at = rest.iter().position(|b| *b == 0)?;
    while at < rest.len() && rest[at] == 0 {
        at += 1;
    }
    let args = &rest[at..];
    let mut end = 0;
    for _ in 0..argc {
        match args[end..].iter().position(|b| *b == 0) {
            Some(i) => end += i + 1,
            None => {
                end = args.len();
                break;
            }
        }
    }
    Some((argc as usize, &args[..end]))
}

fn join_argv(argc: usize, args: &[u8], line: &mut String) {
    line.clear();
    for (i, arg) in args.split(|b| *b == 0).take(argc).enumerate() {
        if i > 0 {
            line.push(' ');
        }
        // `ps` shows control characters (a newline in a prompt) as octal escapes, `\012`: the same here, so a
        // command line stays one line.
        for part in String::from_utf8_lossy(arg).split_inclusive(|c: char| c.is_ascii_control()) {
            match part.chars().last() {
                Some(c) if c.is_ascii_control() => {
                    line.push_str(&part[..part.len() - 1]);
                    line.push_str(&format!("\\{:03o}", c as u32));
                }
                _ => line.push_str(part),
            }
        }
    }
}

/// The argv of a `KERN_PROCARGS2` block joined by spaces into `line`; false when it doesn't parse.
pub fn argv_line(raw: &[u8], line: &mut String) -> bool {
    line.clear();
    let Some((argc, args)) = argv_bytes(raw) else { return false };
    join_argv(argc, args, line);
    !line.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(exe: &str, args: &[&str], env: &[&str]) -> Vec<u8> {
        let mut b = (args.len() as i32).to_ne_bytes().to_vec();
        b.extend_from_slice(exe.as_bytes());
        b.extend_from_slice(&[0, 0, 0]);
        for a in args.iter().chain(env) {
            b.extend_from_slice(a.as_bytes());
            b.push(0);
        }
        b
    }

    #[test]
    fn argv_is_joined_like_ps_args_and_the_environment_is_left_out() {
        let mut line = String::new();
        assert!(argv_line(&block("/Users/u/.local/share/claude/versions/2.1.346", &["claude", "--resume", "abc-123"], &["HOME=/Users/u"]), &mut line));
        assert_eq!(line, "claude --resume abc-123");
        assert!(argv_line(&block("/x/claude", &["claude", "-p", "one\ntwo\tthree"], &[]), &mut line));
        assert_eq!(line, "claude -p one\\012two\\011three");
        assert!(!argv_line(&[1, 0], &mut line));
        assert!(!argv_line(&block("/bin/x", &[], &[]), &mut line));
        // The environment is not part of the arguments a needle is looked for in.
        let zsh = block("/bin/zsh", &["-zsh"], &["CLAUDE_BIN=claude"]);
        let (argc, args) = argv_bytes(&zsh).unwrap();
        assert_eq!((argc, args), (1, &b"-zsh\0"[..]));
        assert!(!contains(args, b"claude"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn this_test_process_is_in_the_list() {
        let me: Vec<String> = std::env::args().collect();
        let lines = command_lines(&[], |l| l.starts_with(me[0].as_str())).expect("the process list reads on macOS");
        assert!(lines.iter().any(|l| *l == me.join(" ")), "{lines:?}");
    }

    /// CPU per read of the list (`cargo test -p ckanban-board procs::tests::cpu_per_read -- --ignored --nocapture`).
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn cpu_per_read() {
        fn cpu() -> f64 {
            let mut u: libc::rusage = unsafe { std::mem::zeroed() };
            unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut u) };
            let t = |v: libc::timeval| v.tv_sec as f64 + v.tv_usec as f64 / 1e6;
            t(u.ru_utime) + t(u.ru_stime)
        }
        let runs = 50;
        let (start, at) = (cpu(), std::time::Instant::now());
        let mut kept = 0;
        for _ in 0..runs {
            kept = command_lines(&crate::provider::terminal::ai_program_names().iter().map(String::as_str).collect::<Vec<_>>(), crate::provider::terminal::is_ai_command).unwrap().len();
        }
        let per = (cpu() - start) / runs as f64;
        println!("{runs} reads: {:.2} ms CPU and {:.2} ms wall per read, {kept} AI lines", per * 1e3, at.elapsed().as_secs_f64() * 1e3 / runs as f64);
    }

    /// Same AI lines as `ps -axo args=` (run by hand: processes may start or end between the two reads).
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn same_lines_as_ps() {
        use crate::provider::terminal::{ai_program_names, is_ai_command};
        let names = ai_program_names();
        let mine: std::collections::BTreeSet<String> = command_lines(&names.iter().map(String::as_str).collect::<Vec<_>>(), is_ai_command).unwrap().into_iter().collect();
        let o = std::process::Command::new("ps").args(["-axo", "args="]).output().unwrap();
        let ps: std::collections::BTreeSet<String> = String::from_utf8_lossy(&o.stdout).lines().filter(|l| is_ai_command(l)).map(|l| l.trim_end().to_string()).collect();
        let mine: std::collections::BTreeSet<String> = mine.into_iter().map(|l| l.trim_end().to_string()).collect();
        println!("in-process {} lines, ps {} lines", mine.len(), ps.len());
        for l in mine.symmetric_difference(&ps) {
            let other = if mine.contains(l) { &ps } else { &mine };
            let best = other.iter().map(|o| o.bytes().zip(l.bytes()).take_while(|(a, b)| a == b).count()).max().unwrap_or(0);
            let from = l.floor_char_boundary(best.saturating_sub(20));
            let to = l.floor_char_boundary((best + 60).min(l.len()));
            println!("only in {} (len {}, same for {best}): {:?}", if mine.contains(l) { "in-process" } else { "ps" }, l.len(), &l[from..to]);
        }
    }
}
