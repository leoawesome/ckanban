//! Processes and connections on Linux, read from `/proc` (no `lsof` or `ps`, which a minimal Linux may not have):
//! who holds a lock file, which processes own a local TCP connection, each process's parent, program and arguments.
//! The parsers are plain functions on text so they are tested on every system; the readers only work on Linux.

use std::collections::HashMap;
use std::path::Path;

/// The pid that holds a `flock` on `file`, from /proc/locks, when it is a ckanban program (its program's name starts
/// with "ckanban"). None elsewhere or when nobody holds it.
pub fn lock_holder(file: &Path) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    let inode = std::fs::metadata(file).ok()?.ino();
    let locks = std::fs::read_to_string("/proc/locks").ok()?;
    flock_pids(&locks, inode).into_iter().find(|pid| exe(*pid).is_some_and(|e| Path::new(&e).file_name().is_some_and(|n| n.to_string_lossy().starts_with("ckanban"))))
}

/// Pids holding a FLOCK on `inode` in /proc/locks text (`1: FLOCK  ADVISORY  WRITE 1234 08:01:5678 0 EOF`).
pub fn flock_pids(locks: &str, inode: u64) -> Vec<u32> {
    locks
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().filter(|w| *w != "->").collect();
            if f.get(1) != Some(&"FLOCK") {
                return None;
            }
            let pid = f.get(4)?.parse::<u32>().ok().filter(|p| *p > 0)?;
            let ino = f.get(5)?.rsplit(':').next()?.parse::<u64>().ok()?;
            (ino == inode).then_some(pid)
        })
        .collect()
}

/// The program a process runs (`/proc/<pid>/exe`), without a " (deleted)" mark.
pub fn exe(pid: u32) -> Option<String> {
    let p = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let s = p.to_string_lossy();
    Some(s.strip_suffix(" (deleted)").unwrap_or(&s).to_string())
}

/// A process's arguments joined by spaces (`/proc/<pid>/cmdline`).
pub fn args(pid: u32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let parts: Vec<String> = raw.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// The parent pid in `/proc/<pid>/stat` text (`pid (comm) state ppid ...`; comm may hold spaces and parentheses).
pub fn stat_ppid(stat: &str) -> Option<u32> {
    let after = &stat[stat.rfind(')')? + 1..];
    after.split_whitespace().nth(1)?.parse().ok()
}

/// The parent pid, process group and session in `/proc/<pid>/stat` text (`pid (comm) state ppid pgrp session ...`).
pub fn stat_fields(stat: &str) -> Option<(u32, u32, u32)> {
    let mut w = stat[stat.rfind(')')? + 1..].split_whitespace().skip(1);
    Some((w.next()?.parse().ok()?, w.next()?.parse().ok()?, w.next()?.parse().ok()?))
}

/// pid -> (parent pid, process group, session) for every process.
pub fn stat_map() -> HashMap<u32, (u32, u32, u32)> {
    pids().into_iter().filter_map(|p| Some((p, stat_fields(&std::fs::read_to_string(format!("/proc/{p}/stat")).ok()?)?))).collect()
}

/// Every pid in /proc.
fn pids() -> Vec<u32> {
    std::fs::read_dir("/proc").map(|d| d.flatten().filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok()).collect()).unwrap_or_default()
}

/// pid -> parent pid for every process.
pub fn parent_map() -> HashMap<u32, u32> {
    pids().into_iter().filter_map(|p| Some((p, stat_ppid(&std::fs::read_to_string(format!("/proc/{p}/stat")).ok()?)?))).collect()
}

/// pid -> program (`exe`, or the first argument when the program can't be read) for every process.
pub fn command_map() -> HashMap<u32, String> {
    pids().into_iter().filter_map(|p| Some((p, exe(p).or_else(|| args(p).map(|a| a.split(' ').next().unwrap_or("").to_string()))?))).collect()
}

/// pid -> arguments for every process.
pub fn args_map() -> HashMap<u32, String> {
    pids().into_iter().filter_map(|p| Some((p, args(p)?))).collect()
}

/// The socket inodes of established TCP connections whose local end is 127.0.0.1:`port`, from /proc/net/tcp and
/// /proc/net/tcp6 text (an IPv4 address mapped into IPv6 counts too).
pub fn local_socket_inodes(tcp: &str, port: u16) -> Vec<u64> {
    let want4 = format!("0100007F:{port:04X}");
    let want6 = format!("0000000000000000FFFF00000100007F:{port:04X}");
    tcp.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let (local, state, inode) = (*f.get(1)?, *f.get(3)?, f.get(9)?.parse::<u64>().ok()?);
            // 01: ESTABLISHED.
            (state == "01" && (local.eq_ignore_ascii_case(&want4) || local.eq_ignore_ascii_case(&want6)) && inode > 0).then_some(inode)
        })
        .collect()
}

/// Listening TCP sockets on `port` in /proc/net/tcp(6) text: (socket inode, address as lsof writes it, such as
/// `127.0.0.1:9222`, `[::1]:9222` or `*:9222` for every address).
pub fn listening_sockets(tcp: &str, port: u16) -> Vec<(u64, String)> {
    let want = format!(":{port:04X}");
    tcp.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let (local, state, inode) = (*f.get(1)?, *f.get(3)?, f.get(9)?.parse::<u64>().ok()?);
            // 0A: LISTEN.
            if state != "0A" || !local.to_ascii_uppercase().ends_with(&want) {
                return None;
            }
            let hex = local.split(':').next()?;
            let addr = match hex.to_ascii_uppercase().as_str() {
                "0100007F" | "0000000000000000FFFF00000100007F" => "127.0.0.1".to_string(),
                "00000000000000000000000001000000" => "[::1]".to_string(),
                "00000000" | "00000000000000000000000000000000" => "*".to_string(),
                other => other.to_string(),
            };
            Some((inode, format!("{addr}:{port}")))
        })
        .collect()
}

/// The listeners on `port` on this computer, as `lsof -Fpn` would print them (`p<pid>` then `n<address>` lines), so
/// the Mac's parser reads both.
pub fn listeners_text(port: u16) -> String {
    let mut socks = Vec::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        socks.extend(listening_sockets(&std::fs::read_to_string(file).unwrap_or_default(), port));
    }
    let mut out = String::new();
    for (inode, addr) in &socks {
        for pid in socket_owners(&[*inode]) {
            out.push_str(&format!("p{pid}\nn{addr}\n"));
        }
    }
    out
}

/// The owners' uids of established TCP connections from 127.0.0.1:`local_port` to 127.0.0.1:`remote_port`, from
/// /proc/net/tcp(6) text. The kernel records each socket's owner, also for root's sockets, whose open files this user
/// can't read.
pub fn connection_uids(tcp: &str, local_port: u16, remote_port: u16) -> Vec<u32> {
    let (l4, r4) = (format!("0100007F:{local_port:04X}"), format!("0100007F:{remote_port:04X}"));
    let (l6, r6) = (format!("0000000000000000FFFF0000{l4}"), format!("0000000000000000FFFF0000{r4}"));
    tcp.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let (local, remote, state, uid) = (*f.get(1)?, *f.get(2)?, *f.get(3)?, f.get(7)?.parse::<u32>().ok()?);
            let ends = (local.eq_ignore_ascii_case(&l4) && remote.eq_ignore_ascii_case(&r4)) || (local.eq_ignore_ascii_case(&l6) && remote.eq_ignore_ascii_case(&r6));
            (state == "01" && ends).then_some(uid)
        })
        .collect()
}

/// `connection_uids` from this computer's /proc/net/tcp and tcp6.
pub fn caller_uids(local_port: u16, remote_port: u16) -> Vec<u32> {
    ["/proc/net/tcp", "/proc/net/tcp6"].iter().flat_map(|f| connection_uids(&std::fs::read_to_string(f).unwrap_or_default(), local_port, remote_port)).collect()
}

/// The pids whose open files include one of these sockets (`/proc/<pid>/fd/* -> socket:[inode]`). Processes of other
/// users can't be read and are left out.
fn socket_owners(inodes: &[u64]) -> Vec<u32> {
    if inodes.is_empty() {
        return Vec::new();
    }
    let names: Vec<String> = inodes.iter().map(|i| format!("socket:[{i}]")).collect();
    let mut out = Vec::new();
    for pid in pids() {
        let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else { continue };
        if fds.flatten().any(|fd| std::fs::read_link(fd.path()).is_ok_and(|t| names.iter().any(|n| t.as_os_str() == n.as_str()))) {
            out.push(pid);
        }
    }
    out
}

/// The pids on the caller's end of a connection to this server: those holding an established socket whose local end
/// is 127.0.0.1:`peer_port` (`lsof -iTCP@127.0.0.1:<port> -sTCP:ESTABLISHED` on a Mac).
pub fn caller_pids(peer_port: u16) -> Vec<u32> {
    let mut inodes = Vec::new();
    for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
        inodes.extend(local_socket_inodes(&std::fs::read_to_string(file).unwrap_or_default(), peer_port));
    }
    socket_owners(&inodes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_flock_holders_of_an_inode() {
        let locks = "1: FLOCK  ADVISORY  WRITE 4321 fd:01:917 0 EOF\n2: POSIX  ADVISORY  WRITE 99 fd:01:917 0 EOF\n3: FLOCK  ADVISORY  WRITE 55 fd:01:12 0 EOF\n4: -> FLOCK  ADVISORY  WRITE 77 fd:01:917 0 EOF\n";
        assert_eq!(flock_pids(locks, 917), vec![4321, 77]);
        assert!(flock_pids(locks, 1).is_empty());
    }

    #[test]
    fn reads_the_parent_from_stat() {
        assert_eq!(stat_ppid("123 (my (odd) prog) S 45 123 123 0 -1"), Some(45));
        assert_eq!(stat_ppid("1 (init) S 0 1 1"), Some(0));
        assert_eq!(stat_ppid("garbage"), None);
        assert_eq!(stat_fields("123 (my (odd) prog) S 45 120 110 0 -1"), Some((45, 120, 110)));
        assert_eq!(stat_fields("garbage"), None);
    }

    #[test]
    fn finds_local_established_sockets_on_a_port() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1E61 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5001 1\n   1: 0100007F:D431 0100007F:1E61 01 00000000:00000000 00:00000000 00000000  1000        0 5002 1\n   2: 0100007F:D431 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5003 1\n   3: 0200007F:D431 0100007F:1E61 01 00000000:00000000 00:00000000 00000000  1000        0 5004 1\n";
        // 0xD431 = 54321: the caller's end (5002); the listening socket (0A) and another address are left out.
        assert_eq!(local_socket_inodes(tcp, 54321), vec![5002]);
        let tcp6 = "  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0000000000000000FFFF00000100007F:D431 0000000000000000FFFF00000100007F:1E61 01 00000000:00000000 00:00000000 00000000  1000        0 6001 1\n";
        assert_eq!(local_socket_inodes(tcp6, 54321), vec![6001]);
    }

    #[test]
    fn finds_listeners_on_a_port() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:240E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7001 1\n   1: 00000000:240E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7002 1\n   2: 0100007F:240E 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 7003 1\n";
        // 0x240E = 9230.
        assert_eq!(listening_sockets(tcp, 9230), vec![(7001, "127.0.0.1:9230".to_string()), (7002, "*:9230".to_string())]);
        let tcp6 = "  sl  local_address remote_address st\n   0: 00000000000000000000000001000000:240E 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 8001 1\n";
        assert_eq!(listening_sockets(tcp6, 9230), vec![(8001, "[::1]:9230".to_string())]);
    }

    #[test]
    fn finds_the_owner_of_a_connection() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:D431 0100007F:1E62 01 00000000:00000000 00:00000000 00000000     0        0 5002 1\n   1: 0100007F:D432 0100007F:1E62 01 00000000:00000000 00:00000000 00000000  1000        0 5003 1\n";
        assert_eq!(connection_uids(tcp, 54321, 7778), vec![0]);
        assert_eq!(connection_uids(tcp, 54322, 7778), vec![1000]);
        assert!(connection_uids(tcp, 54321, 7777).is_empty());
    }
}
