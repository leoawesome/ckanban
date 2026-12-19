//! The caller check's look at processes on a Mac (`guard`), asked of the kernel directly (libproc, sysctl) in place of
//! running `lsof` and `ps`. Starting a program is what gets slow on a very busy Mac: security software checks each one
//! before it runs, and lsof and ps took 1-15 s there; these calls take milliseconds. They see what lsof and ps run as
//! this user see: this user's processes in full, other users' (root's) without their sockets or arguments.
//! Blocking calls: run them on the blocking pool.

use std::collections::HashMap;

/// `struct socket_fdinfo` in <sys/proc_info.h> and the offsets of the fields read, checked against the SDK's header
/// with offsetof (macOS 15, arm64; the layout is the same on x86_64 and hasn't changed since 10.6).
const SOCKET_FDINFO_SIZE: usize = 792;
const SOI_FAMILY: usize = 184;
const SOI_KIND: usize = 256;
const INSI_FPORT: usize = 264;
const INSI_LPORT: usize = 268;
const INSI_VFLAG: usize = 288;
const INSI_FADDR: usize = 296;
const INSI_LADDR: usize = 312;
const TCPSI_STATE: usize = 344;
/// `TSI_S_ESTABLISHED` in <sys/proc_info.h>.
const TSI_S_ESTABLISHED: i32 = 4;
const PROC_PIDFDSOCKETINFO: libc::c_int = 3;
const SOCKINFO_TCP: i32 = 2;
const INI_IPV4: u8 = 1;

/// Every pid on the Mac.
pub fn all_pids() -> Vec<u32> {
    // SAFETY: a null buffer asks for the count; the second call writes at most `cap` pids into a buffer that big.
    unsafe {
        let n = libc::proc_listallpids(std::ptr::null_mut(), 0);
        if n <= 0 {
            return Vec::new();
        }
        let cap = n as usize + 64;
        let mut buf = vec![0 as libc::pid_t; cap];
        let got = libc::proc_listallpids(buf.as_mut_ptr().cast(), (cap * std::mem::size_of::<libc::pid_t>()) as libc::c_int);
        if got <= 0 {
            return Vec::new();
        }
        buf.truncate((got as usize).min(cap));
        buf.into_iter().filter(|p| *p > 0).map(|p| p as u32).collect()
    }
}

/// The open sockets (fd numbers) of `pid`; empty when it can't be read (another user's process, or gone).
fn socket_fds(pid: u32) -> Vec<i32> {
    let size = std::mem::size_of::<libc::proc_fdinfo>();
    // SAFETY: a null buffer asks for the size in bytes; the second call writes at most `bytes` into a buffer that big.
    unsafe {
        let need = libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0);
        if need <= 0 {
            return Vec::new();
        }
        let cap = need as usize / size + 16;
        let mut buf: Vec<libc::proc_fdinfo> = Vec::with_capacity(cap);
        let got = libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDLISTFDS, 0, buf.as_mut_ptr().cast(), (cap * size) as libc::c_int);
        if got <= 0 {
            return Vec::new();
        }
        buf.set_len((got as usize / size).min(cap));
        buf.into_iter().filter(|f| f.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32).map(|f| f.proc_fd).collect()
    }
}

/// An IPv4 or IPv4-mapped address in a `socket_fdinfo` is 127.0.0.1.
fn loopback(info: &[u8], at: usize) -> bool {
    // in4in6_addr: 12 bytes of padding (or ::ffff: for a mapped address), then the IPv4 address.
    info[at + 12..at + 16] == [127, 0, 0, 1]
}

/// Which end of a connection a socket is.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum End {
    /// Its own address is the port asked for: the caller's end.
    Caller,
    /// The other side's address is: this server's end.
    Server,
}

/// Which end of an established TCP connection with 127.0.0.1:`port` one socket's record is (what `lsof
/// -iTCP@127.0.0.1:<port> -sTCP:ESTABLISHED` matches); None when it is neither. A caller that closed its sending side
/// isn't established any more, as with lsof.
pub fn end_at_port(info: &[u8], port: u16) -> Option<End> {
    let int = |at: usize| i32::from_ne_bytes(info[at..at + 4].try_into().unwrap_or([0; 4]));
    if int(SOI_KIND) != SOCKINFO_TCP || !matches!(int(SOI_FAMILY), libc::AF_INET | libc::AF_INET6) || info[INSI_VFLAG] & INI_IPV4 == 0 || int(TCPSI_STATE) != TSI_S_ESTABLISHED {
        return None;
    }
    // The ports are kept in network order in an int.
    let port_of = |at: usize| u16::from_be(int(at) as u16);
    if port_of(INSI_LPORT) == port && loopback(info, INSI_LADDR) {
        Some(End::Caller)
    } else if port_of(INSI_FPORT) == port && loopback(info, INSI_FADDR) {
        Some(End::Server)
    } else {
        None
    }
}

/// The pids holding the caller's end of a connection from 127.0.0.1:`peer_port`, and this process when it holds either
/// end (the checks leave it out, or read from it that the connection is still open). Another program with the server's
/// end is not a caller: a program this server starts holds a copy of its sockets for a moment, until its exec closes
/// them, and counting it refused the user's own browser.
pub fn caller_pids(peer_port: u16) -> Vec<u32> {
    let mut out = Vec::new();
    let own = std::process::id();
    // `u64` elements keep the buffer aligned for the record's 8-byte fields.
    let mut buf = vec![0u64; SOCKET_FDINFO_SIZE / 8];
    for pid in all_pids() {
        for fd in socket_fds(pid) {
            // SAFETY: the buffer holds SOCKET_FDINFO_SIZE bytes, the size of the record asked for.
            let got = unsafe { libc::proc_pidfdinfo(pid as libc::c_int, fd, PROC_PIDFDSOCKETINFO, buf.as_mut_ptr().cast(), SOCKET_FDINFO_SIZE as libc::c_int) };
            if got as usize != SOCKET_FDINFO_SIZE {
                continue;
            }
            // SAFETY: the buffer is SOCKET_FDINFO_SIZE bytes, all of them written by the kernel or zero.
            let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), SOCKET_FDINFO_SIZE) };
            if end_at_port(bytes, peer_port).is_some_and(|e| e == End::Caller || pid == own) {
                out.push(pid);
                break;
            }
        }
    }
    out
}

/// pid -> (parent pid, process group) of every process this user can see (`ps -A -o pid=,ppid=,pgid=`).
pub fn parents_and_groups() -> (HashMap<u32, u32>, HashMap<u32, u32>) {
    let (mut parents, mut groups) = (HashMap::new(), HashMap::new());
    for pid in all_pids() {
        if let Some((ppid, pgid)) = parent_and_group(pid) {
            parents.insert(pid, ppid);
            groups.insert(pid, pgid);
        }
    }
    (parents, groups)
}

/// One process's parent and process group.
pub fn parent_and_group(pid: u32) -> Option<(u32, u32)> {
    let size = std::mem::size_of::<libc::proc_bsdinfo>();
    // SAFETY: proc_bsdinfo is plain data; the call writes at most `size` bytes into it.
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let got = libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size as libc::c_int);
        (got as usize == size).then_some((info.pbi_ppid, info.pbi_pgid))
    }
}

/// The session a process is in; None when it can't be told.
pub fn session(pid: u32) -> Option<u32> {
    // SAFETY: getsid has no preconditions; it fails with -1 for a pid that is gone.
    let s = unsafe { libc::getsid(pid as libc::pid_t) };
    (s > 0).then_some(s as u32)
}

/// A process's program as `ps -o comm=` shows it on a Mac (the path it was started by) and its arguments as `ps -o
/// args=` does (joined by spaces), from `sysctl kern.procargs2`. None for another user's process.
pub fn command_and_args(pid: u32) -> Option<(String, String)> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
    let mut buf = vec![0u8; 256 * 1024];
    let mut len = buf.len();
    // SAFETY: the buffer is `len` bytes; the kernel writes at most that and sets `len` to what it wrote.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    if r != 0 || len < 4 {
        return None;
    }
    parse_procargs(&buf[..len])
}

/// `kern.procargs2`: argc (an int), the path the program was started by, NULs, then argc arguments each ending in NUL.
pub fn parse_procargs(b: &[u8]) -> Option<(String, String)> {
    let argc = i32::from_ne_bytes(b.get(..4)?.try_into().ok()?).max(0) as usize;
    let rest = &b[4..];
    let end = rest.iter().position(|c| *c == 0)?;
    let path = String::from_utf8_lossy(&rest[..end]).into_owned();
    let mut i = end;
    while i < rest.len() && rest[i] == 0 {
        i += 1;
    }
    let args: Vec<String> = rest[i..].split(|c| *c == 0).take(argc).map(|a| String::from_utf8_lossy(a).into_owned()).collect();
    Some((path, args.join(" ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    // A sibling test spawning a program briefly gives its child every socket here,
    // including the caller end. Run each ownership check in its own process.
    fn isolated_socket_test() -> bool {
        const KEY: &str = "CKANBAN_SOCKET_TEST";
        let thread = std::thread::current();
        let name = thread.name().unwrap();
        if std::env::var(KEY).as_deref() == Ok(name) {
            return true;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name])
            .env(KEY, name)
            .status()
            .unwrap();
        assert!(status.success());
        false
    }

    #[test]
    fn finds_both_ends_of_a_loopback_connection_like_lsof() {
        if !isolated_socket_test() {
            return;
        }
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let c = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (_s, _) = l.accept().unwrap();
        let me = std::process::id();
        assert_eq!(caller_pids(c.local_addr().unwrap().port()), vec![me]);
        // The listening port: the listener and both ends of the connection are this process.
        assert_eq!(caller_pids(l.local_addr().unwrap().port()), vec![me]);
        // One that closed its sending side: not established any more.
        c.shutdown(std::net::Shutdown::Write).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(caller_pids(c.local_addr().unwrap().port()).is_empty());
        // A free port: nobody.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert!(caller_pids(free).is_empty());
    }

    /// A program this server starts holds a copy of the server's own sockets for a moment (until its exec closes them).
    /// It is not the caller: counted as one, the user's browser was refused, and stayed refused on that connection.
    #[test]
    fn a_program_holding_the_servers_end_is_not_the_caller() {
        if !isolated_socket_test() {
            return;
        }
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let c = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (s, _) = l.accept().unwrap();
        let hold = |fd: std::os::fd::OwnedFd| std::process::Command::new("/bin/sleep").arg("30").stdin(fd).spawn().unwrap();
        let port = c.local_addr().unwrap().port();
        let mut server_end = hold(s.try_clone().unwrap().into());
        let found = caller_pids(port);
        // One that holds the caller's end is still found.
        let mut callers_end = hold(c.try_clone().unwrap().into());
        let both = caller_pids(port);
        let shared = callers_end.id();
        for p in [&mut server_end, &mut callers_end] {
            let _ = p.kill();
            let _ = p.wait();
        }
        assert_eq!(found, vec![std::process::id()]);
        assert!(both.contains(&shared) && both.contains(&std::process::id()), "{both:?}");
        assert_eq!(both.len(), 2);
    }

    #[test]
    fn reads_parent_group_session_and_arguments() {
        let me = std::process::id();
        let (parents, groups) = parents_and_groups();
        // SAFETY: getppid and getpgrp have no preconditions.
        let (ppid, pgid) = unsafe { (libc::getppid() as u32, libc::getpgrp() as u32) };
        assert_eq!(parents.get(&me), Some(&ppid));
        assert_eq!(groups.get(&me), Some(&pgid));
        // SAFETY: as above.
        assert_eq!(session(me), Some(unsafe { libc::getsid(0) } as u32));
        let (path, args) = command_and_args(me).unwrap();
        let exe = std::env::args().next().unwrap();
        assert_eq!(path, exe);
        assert!(args.starts_with(&exe), "{args}");
    }

    #[test]
    fn parses_procargs() {
        let mut b = 2i32.to_ne_bytes().to_vec();
        b.extend_from_slice(b"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\0\0\0\0Google Chrome\0--flag\0HOME=/x\0");
        assert_eq!(parse_procargs(&b), Some(("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into(), "Google Chrome --flag".into())));
        assert_eq!(parse_procargs(&[1, 0]), None);
    }
}
