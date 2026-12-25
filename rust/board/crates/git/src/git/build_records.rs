//! Removes Rust's old incremental build records once a newer build has replaced them, hourly, in the project folder and
//! in open features' copies (a task's own copy is freed whole after its run, `build_free.rs`). A set goes because no
//! build uses it any more, never because of free space or a folder's size: nothing here reads either.
//!
//! What a set is: `target/<profile>/incremental/<crate>-<id>`, one per crate and kind of build, where the id is the
//! compiler's own id of the crate, made from its name and cargo's settings for it. When those change a new set starts
//! and the old one stays behind for good. One crate can have several current sets: its normal and its test build, or
//! two choices of packages (`cargo test -p a` and `cargo build` can switch on other features of a shared library).
//!
//! How a set is told replaced (`plan`), all of it from what cargo and rustc wrote:
//! 1. cargo keeps one build record per kind of build, `build/<package>/<hash>/`, with a fingerprint: the target, the
//!    profile, the features, the flags and the records of its dependencies. The built file in it names the compiler's
//!    crate id (in its symbols, or in the header of its `.rmeta`), which is the id in the set's name. A set belongs to a
//!    record only when exactly one id is found there.
//! 2. A record is current when it, or a build that uses it, was compiled at least `SETTLED` after the last change to
//!    `Cargo.lock` and to every `Cargo.toml` of the project (its modified time or, when a file was put back with its old
//!    one, the time it was put there). The wait is for a file changed while a build that had already read it ran.
//! 3. With the same target, profile, features and flags, a package's own `Cargo.toml` and `Cargo.lock` alone decide
//!    which packages it depends on. So a record of one of the project's own packages is out of date when the current
//!    record of the same kind has other direct dependencies (one added, removed or in another version), and so is every
//!    record built on an out-of-date one. A package whose `Cargo.toml` has a `dep:` never counts: its optional
//!    dependencies can be on without the record saying so. A set that only differs in the features or settings further
//!    down may be another choice of packages: it stays.
//! 4. The set of an out-of-date record goes when a current record of the same kind has its own set, no record still in
//!    use names the old set, and neither the set nor its record was used for `UNUSED`.
//!
//! Anything else stays: another toolchain's sets, what only a package from elsewhere explains (crates.io, or a folder
//! outside the project), records of a cargo with the older folder layout, a check of a program
//! or test (its record names no id), files that can't be read. A wrong "keep" costs disk space, a wrong "remove" one
//! slower build; the one known way to a wrong remove is two projects with the same package names building into one shared
//! target folder (`CARGO_TARGET_DIR`), which the records don't tell apart. `target/release` is never looked at: the live board runs from it.
//!
//! When: with the hourly clean-up (`trim::run_forever`), one folder at a time on the blocking pool. A folder in use is
//! left for the next hour: a run, chat, setup or huddle of a ticket that works in it, a process working in it or running
//! from it (`target/release` aside), or a build holding cargo's locks. Any of these that can't be checked counts as in
//! use. The ticket's session lock (no run starts in the copy) and merge lock (no task's copy is made from it) are held
//! from that look until the end, and cargo's locks while the sets are worked out again and removed, for at most
//! `HOLD`; what is left then goes an hour later. Follows `dryrun::deletes_on()`: with deletes off it only reports (job
//! `build-records`).
//!
//! The list for a folder, kept sets included, without removing anything:
//! `CKANBAN_RECORDS_DIR=<folder> cargo test -p ckanban-board-git list_build_records -- --ignored --nocapture`

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Map, Value, json};

use super::build_free::{is_board_copy, same_path, size_words};
use super::landing::Git;
use super::ops::{s, set, truthy};
use crate::dryrun;

/// A set used within this time stays, whatever else is known about it.
pub const UNUSED: Duration = Duration::from_secs(2 * 86_400);
/// A build this long after the last change to the Cargo files has certainly read them as they are now.
const SETTLED: Duration = Duration::from_secs(3600);
/// How long cargo's locks (and the ticket's) may be held for one build folder: a build that starts meanwhile waits.
const HOLD: Duration = Duration::from_secs(10);
/// How long the look for processes may take before the folder counts as in use.
const PROCESS_LOOK: Duration = Duration::from_secs(20);
/// Looking for `Cargo.toml` files stops here: a folder with more files than this is left alone.
const MOST_ENTRIES: usize = 50_000;
/// Where cargo builds, relative to the folder.
const TARGETS: [&str; 2] = ["rust/target", "target"];
/// cargo's own locks in a profile's folder; the first is always there.
const LOCKS: [&str; 3] = [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"];

/// The crate ids found in built files, so the same files aren't read again under the locks or an hour later: by file, its
/// time and size, and the ids that were looked for (an `.rmeta`; empty for symbols, which name them all).
pub type Links = HashMap<PathBuf, (SystemTime, u64, Vec<u64>, Ids)>;
type Ids = Option<BTreeSet<u64>>;

/// One build folder's sets of one crate, and what is known about each.
#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    /// The set's folder name.
    pub set: String,
    /// Its kind of build, as cargo names it (`lib-x`, `test-lib-x`, `bin-x`); empty when unknown.
    pub build: String,
    /// The current set of the same crate and kind, when this one may go.
    pub replaced_by: Option<String>,
    pub why: String,
}

/// A removed set (or one that would be, with deletes off).
#[derive(Debug, Clone, PartialEq)]
pub struct Gone {
    /// Relative to the folder, e.g. `rust/target/local/incremental/x-0abc`.
    pub path: String,
    pub bytes: u64,
    pub why: String,
}

fn real_dir(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())
}

fn names(dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<String> = rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).filter_map(|e| e.file_name().into_string().ok()).collect();
    out.sort();
    out
}

/// Not there, or a folder with nothing in it.
fn is_empty(dir: &Path) -> bool {
    match fs::read_dir(dir) {
        Ok(mut rd) => rd.next().is_none(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// The build folders to look at in `root` (relative): `<target>/<profile>` with sets, records and cargo's lock, every
/// folder on the way a real one. Never `release`.
pub fn profiles(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for t in TARGETS {
        let t = Path::new(t);
        if t.ancestors().filter(|a| !a.as_os_str().is_empty()).any(|a| !real_dir(&root.join(a))) {
            continue;
        }
        for p in names(&root.join(t)) {
            let d = root.join(t).join(&p);
            if p != "release" && real_dir(&d.join("incremental")) && real_dir(&d.join("build")) && fs::symlink_metadata(d.join(LOCKS[0])).is_ok_and(|m| m.is_file()) {
                out.push(t.join(p));
            }
        }
    }
    out
}

/// `<crate>-<id>`: the crate and the compiler's id of it (13 digits in base 36).
fn set_id(name: &str) -> Option<(&str, u64)> {
    let (krate, id) = name.rsplit_once('-')?;
    (id.len() == 13 && !krate.is_empty() && id.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())).then_some(())?;
    Some((krate, u64::from_str_radix(id, 36).ok()?))
}

/// When a set was last written: every compile makes a new session folder in it. None when something can't be read.
fn set_changed(dir: &Path) -> Option<SystemTime> {
    let mut last = fs::symlink_metadata(dir).ok()?.modified().ok()?;
    for e in fs::read_dir(dir).ok()? {
        let e = e.ok()?;
        last = last.max(e.metadata().ok()?.modified().ok()?);
    }
    Some(last)
}

fn old(t: SystemTime, now: SystemTime) -> bool {
    now.duration_since(t).is_ok_and(|d| d >= UNUSED)
}

/// The project's Cargo files.
struct Manifests {
    /// When one of them last changed.
    changed: SystemTime,
    /// The project's own packages, whose records show every change of their dependencies (no `dep:`).
    packages: HashSet<String>,
}

/// When a file last changed, or was put where it is (a copy or a moved file keeps its old modified time).
fn changed(m: &fs::Metadata) -> Option<SystemTime> {
    use std::os::unix::fs::MetadataExt;
    let put = SystemTime::UNIX_EPOCH + Duration::new(u64::try_from(m.ctime()).ok()?, u32::try_from(m.ctime_nsec()).ok()?);
    Some(m.modified().ok()?.max(put))
}

/// The package's name in a `Cargo.toml` (none in a workspace's own).
fn package_name(toml: &str) -> Option<&str> {
    let mut lines = toml.lines().map(str::trim).skip_while(|l| *l != "[package]").skip(1).take_while(|l| !l.starts_with('['));
    lines.find_map(|l| l.strip_prefix("name")?.trim_start().strip_prefix('=')?.trim().split('"').nth(1))
}

/// `Cargo.lock` beside the target folder and every `Cargo.toml` below it. None: no `Cargo.lock`, too many files, or
/// something can't be read (then nothing is removed).
fn manifests(workspace: &Path) -> Option<Manifests> {
    let mut last = changed(&fs::metadata(workspace.join("Cargo.lock")).ok()?)?;
    let mut packages: HashMap<String, bool> = HashMap::new();
    let mut seen = 0;
    let mut stack = vec![workspace.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).ok()? {
            let e = e.ok()?;
            seen += 1;
            if seen > MOST_ENTRIES {
                return None;
            }
            let name = e.file_name();
            if e.file_type().ok()?.is_dir() {
                let n = name.to_string_lossy();
                if !(n.starts_with('.') || n == "node_modules" || n == "target") {
                    stack.push(e.path());
                }
            } else if name == "Cargo.toml" {
                // A linked one counts with the file it points at.
                last = last.max(changed(&fs::metadata(e.path()).ok()?)?).max(changed(&e.metadata().ok()?)?);
                let text = fs::read_to_string(e.path()).ok()?;
                if let Some(p) = package_name(&text) {
                    let clear = !text.contains("dep:");
                    // The same name twice: can't tell which of them a record is of.
                    packages.entry(p.to_string()).and_modify(|c| *c = false).or_insert(clear);
                }
            }
        }
    }
    Some(Manifests { changed: last, packages: packages.into_iter().filter(|p| p.1).map(|p| p.0).collect() })
}

/// One build record: a crate built one way.
struct Record {
    dir: PathBuf,
    package: String,
    /// As cargo names it, e.g. `test-lib-x`.
    name: String,
    /// The crate's name as the compiler has it, from the `.d` file beside the built file.
    krate: Option<String>,
    /// Everything that sets this kind of build apart, except its dependencies.
    kind: String,
    /// Its direct dependencies: cargo's id of the package (name, version and source) and the name it is used by.
    direct: BTreeSet<(u64, String)>,
    /// The fingerprints of the records it was built on.
    on: Vec<u64>,
    /// Its own fingerprint, as `on` names it. None while a build of it failed or never finished.
    fingerprint: Option<u64>,
    /// When it, or a build that uses it, was last compiled.
    used: SystemTime,
}

fn read_record(dir: &Path, package: &str) -> Option<Record> {
    let f = dir.join("fingerprint");
    let mut jsons = fs::read_dir(&f).ok()?.flatten().filter_map(|e| e.file_name().into_string().ok()).filter_map(|n| n.strip_suffix(".json").map(str::to_string));
    let name = jsons.next()?;
    if jsons.next().is_some() {
        return None;
    }
    let j: Value = serde_json::from_slice(&fs::read(f.join(format!("{name}.json"))).ok()?).ok()?;
    let part = |k: &str| j.get(k).map(Value::to_string);
    let mut kind = vec![package.to_string(), name.clone()];
    for k in ["rustc", "features", "target", "profile", "path", "rustflags", "config", "compile_kind"] {
        kind.push(part(k)?);
    }
    let (mut direct, mut on) = (BTreeSet::new(), Vec::new());
    for d in j.get("deps")?.as_array()? {
        direct.insert((d.get(0)?.as_u64()?, d.get(1)?.as_str()?.to_string()));
        on.push(d.get(3)?.as_u64()?);
    }
    let fingerprint = fs::read_to_string(f.join(&name)).ok().and_then(|h| hex_le(h.trim()));
    // Written as its compile starts. A build script's run has none: its fingerprint's time then.
    let used = fs::metadata(f.join("invoked.timestamp")).or_else(|_| fs::metadata(f.join(format!("{name}.json")))).ok()?.modified().ok()?;
    let hash = format!("-{}", dir.file_name()?.to_str()?);
    let krate = fs::read_dir(dir.join("out")).ok().and_then(|rd| {
        let mut found = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter_map(|n| n.strip_suffix(".d").map(|x| x.strip_suffix(&hash).unwrap_or(x).to_string()));
        found.next().filter(|_| found.next().is_none())
    });
    Some(Record { dir: dir.to_path_buf(), package: package.to_string(), name, krate, kind: kind.join("|"), direct, on, fingerprint, used })
}

/// 16 hex digits, the lowest byte first: how cargo writes a fingerprint's number.
fn hex_le(h: &str) -> Option<u64> {
    if h.len() != 16 || !h.is_ascii() {
        return None;
    }
    let mut b = [0u8; 8];
    for (i, x) in b.iter_mut().enumerate() {
        *x = u8::from_str_radix(&h[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(u64::from_le_bytes(b))
}

/// `<package>/<hash>` folders under `build`, and the packages with one that can't be read (its first build stopped
/// halfway, or another format).
fn read_records(build: &Path) -> (Vec<Record>, HashSet<String>) {
    let (mut out, mut unread) = (Vec::new(), HashSet::new());
    for p in names(build) {
        for h in names(&build.join(&p)) {
            let d = build.join(&p).join(&h);
            match read_record(&d, &p) {
                Some(r) => out.push(r),
                // cargo makes an empty folder for a record it only thought about: nothing was built there.
                None if ["fingerprint", "out"].iter().all(|x| is_empty(&d.join(x))) => {}
                None => {
                    unread.insert(p.clone());
                }
            }
        }
    }
    (out, unread)
}

/// A dependency was in use whenever something built on it was compiled.
fn spread_use(rs: &mut [Record], by_fp: &HashMap<u64, Vec<usize>>) {
    let mut order: Vec<usize> = (0..rs.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(rs[i].used));
    let mut done = vec![false; rs.len()];
    // Newest first: the first visit brings the latest use.
    for start in order {
        let at = rs[start].used;
        let mut stack = vec![start];
        while let Some(i) = stack.pop() {
            if std::mem::replace(&mut done[i], true) {
                continue;
            }
            rs[i].used = rs[i].used.max(at);
            stack.extend(rs[i].on.iter().filter_map(|f| by_fp.get(f)).flatten().filter(|&&d| !done[d]));
        }
    }
}

/// The records no build can use any more (step 3 above), each with the crate whose dependencies changed. `settled`:
/// what was used after it is current. Records between the last change and then are neither.
fn out_of_date(rs: &[Record], by_fp: &HashMap<u64, Vec<usize>>, m: &Manifests, settled: SystemTime) -> HashMap<usize, String> {
    let manifests = m.changed;
    // Each kind's dependencies today; None when two current records disagree.
    let mut today: HashMap<&str, Option<&BTreeSet<(u64, String)>>> = HashMap::new();
    for r in rs.iter().filter(|r| r.used > settled) {
        today.entry(&r.kind).and_modify(|d| *d = d.filter(|x| **x == r.direct)).or_insert(Some(&r.direct));
    }
    let mut out: HashMap<usize, String> = HashMap::new();
    for (i, r) in rs.iter().enumerate() {
        // A build script's run lists other packages' runs, which its (empty) features don't explain.
        if r.used <= manifests && m.packages.contains(&r.package) && !r.name.starts_with("run-build-script") && matches!(today.get(r.kind.as_str()), Some(Some(d)) if **d != r.direct) {
            out.insert(i, r.krate.clone().unwrap_or_else(|| r.name.clone()));
        }
    }
    // Everything built on one of them, however far.
    loop {
        let more: Vec<(usize, String)> = rs
            .iter()
            .enumerate()
            .filter(|(i, r)| r.used <= manifests && !out.contains_key(i))
            .filter_map(|(i, r)| {
                let hit = r.on.iter().filter_map(|f| by_fp.get(f)).find(|ds| ds.iter().all(|d| out.contains_key(d)))?;
                Some((i, out[&hit[0]].clone()))
            })
            .collect();
        if more.is_empty() {
            return out;
        }
        out.extend(more);
    }
}

/// The compiler's ids of `krate` in what the record built. None: nothing readable names one, or a file can't be read.
fn ids_in(r: &Record, krate: &str, sets: &[u64], links: &mut Links) -> Ids {
    let mut files = Vec::new();
    for e in fs::read_dir(r.dir.join("out")).ok()? {
        let e = e.ok()?;
        let m = e.metadata().ok()?;
        let n = e.file_name().into_string().ok()?;
        if m.is_file() && m.len() > 0 && !n.ends_with(".d") && !n.ends_with(".o") {
            files.push((n.ends_with(".rmeta"), e.path(), m.modified().ok()?, m.len()));
        }
    }
    // The header file of a library is far smaller than the library and says the same.
    if files.iter().any(|f| f.0) {
        files.retain(|f| f.0);
    }
    let mut all = BTreeSet::new();
    for (meta, path, at, len) in files {
        let asked = if meta { sets.to_vec() } else { Vec::new() };
        let known = links.get(&path).filter(|k| k.0 == at && k.1 == len && k.2 == asked).map(|k| k.3.clone());
        let ids = match known {
            Some(ids) => ids,
            None => {
                // An `.rmeta` holds the plain number among other data, so only the sets there are can be looked for.
                let ids = if meta { scan(&path, 8, |b| sets.iter().copied().filter(|id| b.windows(8).any(|w| w == id.to_le_bytes())).collect()) } else { symbol_ids(&path, krate) };
                links.insert(path, (at, len, asked, ids.clone()));
                ids
            }
        };
        all.extend(ids?);
    }
    (!all.is_empty()).then_some(all)
}

/// The ids in the file's symbol names: `Cs<id in base 62>_<length><crate>` (Rust's v0 names).
fn symbol_ids(path: &Path, krate: &str) -> Ids {
    let re = regex::bytes::Regex::new(&format!("Cs([0-9a-zA-Z]{{0,11}})_{}{}", krate.len(), regex::escape(krate))).ok()?;
    scan(path, krate.len() + 32, |b| re.captures_iter(b).filter_map(|c| base62(&c[1])).collect())
}

fn base62(digits: &[u8]) -> Option<u64> {
    if digits.is_empty() {
        return Some(1);
    }
    let mut n: u64 = 0;
    for d in digits {
        let v = match d {
            b'0'..=b'9' => d - b'0',
            b'a'..=b'z' => d - b'a' + 10,
            _ => d - b'A' + 36,
        };
        n = n.checked_mul(62)?.checked_add(v.into())?;
    }
    n.checked_add(2)
}

/// Reads a file (up to 200 MB) a piece at a time; `overlap` bytes are looked at twice, so nothing is cut in half.
fn scan(path: &Path, overlap: usize, mut look: impl FnMut(&[u8]) -> Vec<u64>) -> Ids {
    let mut f = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; 1 << 20];
    let (mut kept, mut out) = (0, BTreeSet::new());
    loop {
        let n = f.read(&mut buf[kept..]).ok()?;
        if n == 0 {
            return Some(out);
        }
        let end = kept + n;
        out.extend(look(&buf[..end]));
        let from = end.saturating_sub(overlap);
        buf.copy_within(from..end, 0);
        kept = end - from;
    }
}

/// Every set of one build folder (`dir` is `<workspace>/target/<profile>`) with what is known about it; `replaced_by`
/// on those that may go. Reads only. Cheap while no crate has a second set that wasn't used lately.
pub fn plan(dir: &Path, now: SystemTime, links: &mut Links) -> Vec<Verdict> {
    let inc = dir.join("incremental");
    let sets = names(&inc);
    let mut by_crate: HashMap<&str, Vec<(&str, u64, Option<SystemTime>)>> = HashMap::new();
    for n in &sets {
        if let Some((k, id)) = set_id(n) {
            by_crate.entry(k).or_default().push((n, id, set_changed(&inc.join(n))));
        }
    }
    let mut out: Vec<Verdict> = Vec::new();
    let keep = |set: &str, build: &str, why: &str| Verdict { set: set.into(), build: build.into(), replaced_by: None, why: why.into() };
    let is_old = |t: &Option<SystemTime>| t.is_some_and(|t| old(t, now));
    let worth = by_crate.values().any(|v| v.len() > 1 && v.iter().any(|x| is_old(&x.2)));
    let manifests = if worth { dir.parent().and_then(Path::parent).and_then(manifests) } else { None };
    let Some(manifests) = manifests else {
        let why = if worth { "can't tell when the project's Cargo files changed" } else { "no crate has a second set that was unused for 2 days" };
        return sets.iter().map(|n| keep(n, "", why)).collect();
    };
    let (mut rs, unread) = read_records(&dir.join("build"));
    let mut by_fp: HashMap<u64, Vec<usize>> = HashMap::new();
    for (i, r) in rs.iter().enumerate() {
        if let Some(f) = r.fingerprint {
            by_fp.entry(f).or_default().push(i);
        }
    }
    spread_use(&mut rs, &by_fp);
    let settled = manifests.changed + SETTLED;
    let gone = out_of_date(&rs, &by_fp, &manifests, settled);
    // Per crate, the ids each of its records names. Only read for a crate that has an out-of-date record.
    let mut named: HashMap<&str, Vec<(usize, BTreeSet<u64>)>> = HashMap::new();
    for krate in gone.keys().filter_map(|&i| rs[i].krate.as_deref()).collect::<BTreeSet<_>>() {
        let Some((&k, group)) = by_crate.get_key_value(krate).filter(|(_, g)| g.len() > 1 && g.iter().any(|x| is_old(&x.2))) else { continue };
        let ids: Vec<u64> = group.iter().map(|x| x.1).collect();
        let found = rs.iter().enumerate().filter(|(_, r)| r.krate.as_deref() == Some(k)).filter_map(|(i, r)| Some((i, ids_in(r, k, &ids, links)?)));
        named.insert(k, found.collect());
    }
    for n in &sets {
        let Some((krate, id)) = set_id(n) else {
            out.push(keep(n, "", "unknown name"));
            continue;
        };
        let group = &by_crate[krate];
        if group.len() < 2 {
            out.push(keep(n, "", "the crate's only set"));
            continue;
        }
        if !group.iter().any(|x| x.0 == n && is_old(&x.2)) {
            out.push(keep(n, "", "used within 2 days"));
            continue;
        }
        let Some(named) = named.get(krate) else {
            out.push(keep(n, "", "no build of the crate is out of date"));
            continue;
        };
        let users: Vec<_> = named.iter().filter(|(_, ids)| ids.contains(&id)).collect();
        // The record it belongs to names no other id. A program names its own package's library too when both have the
        // same name: such a record can't be matched, but keeps the library's set only while it may still be current.
        let owners: Vec<_> = users.iter().filter(|(_, ids)| ids.len() == 1).map(|u| u.0).collect();
        let &[i] = owners.as_slice() else {
            out.push(keep(n, "", if users.is_empty() { "no build record names it" } else { "can't tell which build uses it" }));
            continue;
        };
        let r = &rs[i];
        let Some(changed) = gone.get(&i) else {
            out.push(keep(n, &r.name, if r.used > settled { "current" } else { "may still be current" }));
            continue;
        };
        if unread.contains(&r.package) || users.iter().any(|u| !gone.contains_key(&u.0)) {
            out.push(keep(n, &r.name, "another build may use it"));
            continue;
        }
        if !old(r.used, now) {
            out.push(keep(n, &r.name, "replaced, but used within 2 days"));
            continue;
        }
        let newer = named
            .iter()
            .filter(|(j, ids)| rs[*j].used > settled && rs[*j].kind == r.kind && ids.len() == 1)
            .find_map(|(_, ids)| group.iter().find(|g| ids.contains(&g.1) && g.0 != n));
        match newer {
            Some(g) => out.push(Verdict {
                set: n.clone(),
                build: r.name.clone(),
                replaced_by: Some(g.0.into()),
                why: format!("replaced by {}: the dependencies of {changed} changed; last used {}", g.0, day(r.used)),
            }),
            None => out.push(keep(n, &r.name, "out of date, but no newer set of the same kind")),
        }
    }
    out
}

fn day(t: SystemTime) -> String {
    let ms = t.duration_since(SystemTime::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
    ckanban_core::time::iso(ms).chars().take(10).collect()
}

/// cargo's own locks of a build folder, all of them, without waiting. They go with the files. None: a build has one, or
/// they can't be taken.
fn cargo_locks(dir: &Path) -> Option<Vec<fs::File>> {
    let mut held = Vec::new();
    for (n, name) in LOCKS.iter().enumerate() {
        let p = dir.join(name);
        match fs::symlink_metadata(&p) {
            Ok(m) if m.is_file() => {}
            Err(e) if n > 0 && e.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return None,
        }
        let f = fs::File::open(&p).ok()?;
        f.try_lock().ok()?;
        held.push(f);
    }
    Some(held)
}

/// Removes the replaced sets of one build folder with cargo's locks held; the sets are worked out again under them.
/// `free` is asked before each set. Stops after `HOLD`, but removes at least one, so a slow Mac gets there too.
fn clean(root: &Path, rel: &Path, now: SystemTime, links: &mut Links, free: &dyn Fn() -> bool) -> Vec<Gone> {
    let started = Instant::now();
    let dir = root.join(rel);
    let mut out = Vec::new();
    if !profiles(root).iter().any(|p| p == rel) {
        return out;
    }
    let Some(_locks) = cargo_locks(&dir) else { return out };
    for v in plan(&dir, now, links).into_iter().filter(|v| v.replaced_by.is_some()) {
        if (!out.is_empty() && started.elapsed() > HOLD) || !free() {
            break;
        }
        let path = rel.join("incremental").join(&v.set);
        // Checks again that it is a real folder inside `root`, and never goes through a symlink.
        let bytes = super::trim::remove_dirs(root, std::slice::from_ref(&path));
        if fs::symlink_metadata(root.join(&path)).is_err() {
            out.push(Gone { path: path.to_string_lossy().into_owned(), bytes, why: v.why });
        }
    }
    out
}

/// A process works in `dir` or runs a program from it (one in its `target/release` aside). Can't tell: true.
async fn used_by_process(dir: &Path) -> bool {
    let Ok(real) = fs::canonicalize(dir) else { return true };
    let mut cmd = tokio::process::Command::new("lsof");
    cmd.args(["-w", "-d", "cwd,txt", "-Ffn"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let Ok(Ok(out)) = tokio::time::timeout(PROCESS_LOOK, cmd.output()).await else { return true };
    // lsof exits 1 when it couldn't read some processes; what it printed still counts.
    out.stdout.is_empty() || names_use_of(&String::from_utf8_lossy(&out.stdout), &real)
}

/// `lsof -Ffn` output: an `f` line (`fcwd`, `ftxt`), then its `n` line with the path.
fn names_use_of(lsof: &str, real: &Path) -> bool {
    let releases = TARGETS.map(|t| real.join(t).join("release"));
    let mut runs = false;
    lsof.lines().any(|l| {
        if let Some(f) = l.strip_prefix('f') {
            runs = f == "txt";
        }
        let Some(p) = l.strip_prefix('n').map(Path::new) else { return false };
        p.starts_with(real) && !(runs && releases.iter().any(|r| p.starts_with(r)))
    })
}

/// A folder to tidy: the project folder (`main_id` None) or an open feature's copy.
struct Place {
    slug: String,
    dir: PathBuf,
    main_id: Option<String>,
}

impl Git {
    /// One pass over every board's project folder and its open features' copies, one after the other.
    pub async fn tidy_build_records(self: &Arc<Self>, now: SystemTime, deleting: bool) -> Vec<Gone> {
        let mut out = Vec::new();
        let ops = self.ops.clone();
        let places = tokio::task::spawn_blocking(move || {
            let mut out: Vec<Place> = Vec::new();
            let mut seen = HashSet::new();
            for p in ops.profiles() {
                let (Some(slug), Some(path)) = (s(&p, "slug"), set(&p, "path").map(PathBuf::from)) else { continue };
                let Ok(real) = fs::canonicalize(&path) else { continue };
                if seen.insert(real) {
                    out.push(Place { slug: slug.into(), dir: path.clone(), main_id: None });
                }
                for t in ops.open_tickets(slug) {
                    let (Some(id), Some(wt)) = (s(&t, "id"), set(&t, "worktree")) else { continue };
                    if truthy(&t, "main") && set(&t, "workdir").is_none() && ckanban_core::layout::is_ticket_id(id) && is_board_copy(&path, slug, id, Path::new(wt)) {
                        out.push(Place { slug: slug.into(), dir: wt.into(), main_id: Some(id.into()) });
                    }
                }
            }
            out
        })
        .await
        .unwrap_or_default();
        for p in places {
            out.extend(self.tidy_place(&p, now, deleting).await);
        }
        // Forget files that went.
        let mut links = std::mem::take(&mut *self.record_links.lock());
        let links = tokio::task::spawn_blocking(move || {
            links.retain(|p, _| p.exists());
            links
        })
        .await
        .unwrap_or_default();
        *self.record_links.lock() = links;
        out
    }

    async fn tidy_place(self: &Arc<Self>, p: &Place, now: SystemTime, deleting: bool) -> Vec<Gone> {
        // First without any lock: mostly there is nothing to remove, and this fills `links` for the look under them.
        let (me, root) = (self.clone(), p.dir.clone());
        let found: Vec<(PathBuf, Vec<Verdict>)> = tokio::task::spawn_blocking(move || {
            let mut links = std::mem::take(&mut *me.record_links.lock());
            let mut out = Vec::new();
            for rel in profiles(&root) {
                let vs: Vec<Verdict> = plan(&root.join(&rel), now, &mut links).into_iter().filter(|v| v.replaced_by.is_some()).collect();
                if !vs.is_empty() {
                    out.push((rel, vs));
                }
            }
            *me.record_links.lock() = links;
            out
        })
        .await
        .unwrap_or_default();
        if found.is_empty() {
            return Vec::new();
        }
        if !deleting {
            return self.report_records(p, found).await;
        }
        // No run starts in the copy (session lock) and no task's copy is made from it (merge lock) until the end.
        let (session, merges) = self.records_locks(p).await;
        let out = {
            let held = session.as_ref().map(|l| l.try_lock()).transpose();
            let held_merges: Result<Vec<_>, _> = merges.iter().map(|(_, l)| l.try_lock()).collect();
            match (&held, &held_merges) {
                (Ok(_), Ok(_)) => self.tidy_locked(p, found, now).await,
                _ => Vec::new(),
            }
        };
        if let (Some(l), Some(id)) = (&session, &p.main_id) {
            self.drop_session_lock(&p.slug, id, l);
        }
        for (id, l) in &merges {
            self.drop_merge_lock(&p.slug, id, l);
        }
        out
    }

    /// The feature's session and merge lock; for a project folder the merge locks of the features that work in it
    /// (without version history their tasks' copies are made from it).
    #[allow(clippy::type_complexity)]
    async fn records_locks(&self, p: &Place) -> (Option<Arc<tokio::sync::Mutex<()>>>, Vec<(String, Arc<tokio::sync::Mutex<()>>)>) {
        if let Some(id) = &p.main_id {
            return (Some(self.session_lock(&p.slug, id)), vec![(id.clone(), self.merge_lock(&p.slug, id))]);
        }
        let mains = self.open_of(&p.slug).await.into_iter().filter(|t| truthy(t, "main") && set(t, "worktree").is_none());
        (None, mains.filter_map(|t| s(&t, "id").map(|id| (id.to_string(), self.merge_lock(&p.slug, id)))).collect())
    }

    async fn open_of(&self, slug: &str) -> Vec<Value> {
        let (ops, sl) = (self.ops.clone(), slug.to_string());
        tokio::task::spawn_blocking(move || ops.open_tickets(&sl)).await.unwrap_or_default()
    }

    /// A run, chat, setup or huddle of any ticket on any board that works in this folder, Done ones too. Blocking.
    fn folder_in_use(&self, dir: &Path) -> bool {
        self.setup_in(dir)
            || self.ops.working().iter().any(|(slug, t)| match set(t, "workdir").or(set(t, "worktree")) {
                Some(w) => same_path(Path::new(w), dir),
                // Its board can't be read: can't tell.
                None => self.ops.profile(slug).as_ref().and_then(|p| set(p, "path")).is_none_or(|p| same_path(Path::new(p), dir)),
            })
    }

    async fn tidy_locked(self: &Arc<Self>, p: &Place, found: Vec<(PathBuf, Vec<Verdict>)>, now: SystemTime) -> Vec<Gone> {
        // Asked before each set, so a run that starts meanwhile stops it.
        let (me, dir) = (self.clone(), p.dir.clone());
        let free = move || !me.folder_in_use(&dir);
        // Still the open feature's copy.
        if let Some(id) = &p.main_id {
            let t = self.ops.ticket(&p.slug, id);
            if !t.is_some_and(|t| s(&t, "status") != Some("done") && set(&t, "worktree").map(PathBuf::from).as_ref() == Some(&p.dir)) {
                return Vec::new();
            }
        }
        if used_by_process(&p.dir).await {
            return Vec::new();
        }
        let (me, root) = (self.clone(), p.dir.clone());
        let out = tokio::task::spawn_blocking(move || {
            let mut links = std::mem::take(&mut *me.record_links.lock());
            let out: Vec<Gone> = found.iter().flat_map(|(rel, _)| clean(&root, rel, now, &mut links, &free)).collect();
            *me.record_links.lock() = links;
            out
        })
        .await
        .unwrap_or_default();
        for g in &out {
            eprintln!("build records: removed {} in {} ({}), {}", g.path, p.dir.display(), size_words(g.bytes), g.why);
        }
        if !out.is_empty() {
            eprintln!("build records: removed {} replaced sets in {} ({})", out.len(), p.dir.display(), size_words(out.iter().map(|g| g.bytes).sum()));
        }
        out
    }

    /// Deletes off: each set is written to the report once per start of the board.
    async fn report_records(&self, p: &Place, found: Vec<(PathBuf, Vec<Verdict>)>) -> Vec<Gone> {
        let mut out = Vec::new();
        for (rel, vs) in found {
            for v in vs {
                let path = rel.join("incremental").join(&v.set);
                let full = p.dir.join(&path);
                let size = {
                    let f = full.clone();
                    tokio::task::spawn_blocking(move || super::trim::tree_size(&f)).await.unwrap_or(0)
                };
                let g = Gone { path: path.to_string_lossy().into_owned(), bytes: size, why: v.why };
                if self.trim_reported.lock().insert(full.to_string_lossy().into_owned()) {
                    let mut d = Map::new();
                    d.insert("board".into(), json!(p.slug));
                    if let Some(id) = &p.main_id {
                        d.insert("ticket".into(), json!(id));
                    }
                    d.insert("path".into(), json!(full.to_string_lossy()));
                    d.insert("action".into(), json!("delete"));
                    d.insert("bytes".into(), json!(g.bytes));
                    d.insert("reason".into(), json!(g.why));
                    dryrun::report(&self.root, "build-records", d);
                }
                out.push(g);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests;
