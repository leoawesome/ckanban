//! Part of a file (`Range` requests, RFC 9110 section 14): an iPhone plays a recording only this way, and moving to
//! another point in one needs it in every browser.

use std::io::SeekFrom;
use std::path::Path;

use bytes::Bytes;
use hyper::header::{ACCEPT_RANGES, CONTENT_RANGE, HeaderValue, IF_RANGE, RANGE};
use hyper::{HeaderMap, Response, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::web::{Body, full};

/// What a request wants of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wanted {
    Whole,
    /// First and last byte, both included.
    Part(u64, u64),
    /// Nothing the file has: answered with 416.
    Outside,
}

/// Reads `Range` for a file of `len` bytes. Another unit or several parts at once get the whole file, as the standard
/// allows; so does `If-Range`, since files here carry no version to compare.
pub fn wanted(h: &HeaderMap, len: u64) -> Wanted {
    let Some(v) = h.get(RANGE) else { return Wanted::Whole };
    let Some((unit, spec)) = v.to_str().ok().and_then(|v| v.split_once('=')) else { return Wanted::Whole };
    if !unit.trim().eq_ignore_ascii_case("bytes") || spec.contains(',') || h.contains_key(IF_RANGE) {
        return Wanted::Whole;
    }
    part(spec.trim(), len).map_or(Wanted::Outside, |(a, b)| Wanted::Part(a, b))
}

fn part(spec: &str, len: u64) -> Option<(u64, u64)> {
    let (from, to) = spec.split_once('-')?;
    // Digits only: `parse` alone takes a "+". A number too big for u64 means "to the end".
    let number = |s: &str| (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().unwrap_or(u64::MAX));
    let last = len.checked_sub(1)?;
    if from.is_empty() {
        let n = number(to).filter(|n| *n > 0)?;
        return Some((len.saturating_sub(n), last));
    }
    let from = number(from).filter(|f| *f <= last)?;
    let to = if to.is_empty() { last } else { number(to).filter(|t| *t >= from)?.min(last) };
    Some((from, to))
}

/// Says on an answer that parts can be asked for and, for a part, which one it is.
pub fn mark(r: &mut Response<Body>, wanted: Wanted, len: u64) {
    r.headers_mut().insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Wanted::Part(a, b) = wanted {
        *r.status_mut() = StatusCode::PARTIAL_CONTENT;
        r.headers_mut().insert(CONTENT_RANGE, format!("bytes {a}-{b}/{len}").parse().expect("digits"));
    }
}

/// The 416 for a part the file doesn't have.
pub fn outside(len: u64) -> Response<Body> {
    let mut r = Response::new(full(Bytes::new()));
    *r.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
    r.headers_mut().insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    r.headers_mut().insert(CONTENT_RANGE, format!("bytes */{len}").parse().expect("digits"));
    r
}

/// An attachment, whole or the part the request asks for. It is read into memory: attachments are 25 MB at most.
pub async fn file(path: &Path, h: &HeaderMap) -> std::io::Result<Response<Body>> {
    let mut f = tokio::fs::File::open(path).await?;
    let len = f.metadata().await?.len();
    let want = wanted(h, len);
    let (from, size) = match want {
        Wanted::Whole => (0, len),
        Wanted::Part(a, b) => (a, b - a + 1),
        Wanted::Outside => return Ok(outside(len)),
    };
    f.seek(SeekFrom::Start(from)).await?;
    let mut bytes = Vec::with_capacity(size as usize);
    f.take(size).read_to_end(&mut bytes).await?;
    let mut r = Response::new(full(Bytes::from(bytes)));
    mark(&mut r, want, len);
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(range: &str, len: u64) -> Wanted {
        wanted(&HeaderMap::from_iter([(RANGE, range.parse().unwrap())]), len)
    }

    #[test]
    fn parts_of_a_file() {
        assert_eq!(wanted(&HeaderMap::new(), 10), Wanted::Whole);
        assert_eq!(ask("bytes=0-1", 10), Wanted::Part(0, 1));
        assert_eq!(ask("bytes=0-", 10), Wanted::Part(0, 9));
        assert_eq!(ask("Bytes=4-99999999999999999999999", 10), Wanted::Part(4, 9));
        assert_eq!(ask("bytes=-3", 10), Wanted::Part(7, 9));
        assert_eq!(ask("bytes=-30", 10), Wanted::Part(0, 9));
        for bad in ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=-", "bytes=x-2", "bytes=+1-2", "bytes=1", "bytes="] {
            assert_eq!(ask(bad, 10), Wanted::Outside, "{bad}");
        }
        assert_eq!(ask("bytes=0-", 0), Wanted::Outside);
        // Another unit, several parts, or a version to compare: the whole file.
        assert_eq!(ask("lines=1-2", 10), Wanted::Whole);
        assert_eq!(ask("bytes=0-1,4-5", 10), Wanted::Whole);
        let h = HeaderMap::from_iter([(RANGE, "bytes=0-1".parse().unwrap()), (IF_RANGE, "\"x\"".parse().unwrap())]);
        assert_eq!(wanted(&h, 10), Wanted::Whole);
    }
}
