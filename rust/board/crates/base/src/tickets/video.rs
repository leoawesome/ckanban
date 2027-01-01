//! Whether a file really is an mp4 video. Only the headers of its parts are read, never the file as a whole: a video can
//! be many gigabytes. Lengths come from the file, so every one is checked.

use std::io::{Read, Result, Seek, SeekFrom};

/// The most parts looked at; the list of tracks of an ordinary video is among the first few.
const PARTS: usize = 4096;

/// One part (an ISO "box"): its name, and where what it holds starts and ends.
struct Part {
    name: [u8; 4],
    from: u64,
    to: u64,
}

struct Parts<'a, R> {
    r: &'a mut R,
    left: usize,
}

impl<R: Read + Seek> Parts<'_, R> {
    /// The part that starts at `at`; None when there is none or its length can't be right.
    fn at(&mut self, at: u64, end: u64) -> Result<Option<Part>> {
        if self.left == 0 || end.saturating_sub(at) < 8 {
            return Ok(None);
        }
        self.left -= 1;
        self.r.seek(SeekFrom::Start(at))?;
        let mut head = [0u8; 8];
        self.r.read_exact(&mut head)?;
        let [a, b, c, d, name @ ..] = head;
        let (size, start) = match u32::from_be_bytes([a, b, c, d]) {
            0 => (end - at, 8),
            1 if end - at >= 16 => {
                let mut long = [0u8; 8];
                self.r.read_exact(&mut long)?;
                (u64::from_be_bytes(long), 16)
            }
            n => (u64::from(n), 8),
        };
        let to = at.checked_add(size).filter(|to| size >= start && *to <= end);
        Ok(to.map(|to| Part { name, from: at + start, to }))
    }

    /// The first part named `name` between `at` and `end`.
    fn find(&mut self, name: &[u8; 4], mut at: u64, end: u64) -> Result<Option<Part>> {
        while let Some(p) = self.at(at, end)? {
            if p.name == *name {
                return Ok(Some(p));
            }
            at = p.to;
        }
        Ok(None)
    }

    /// Whether a track is one of pictures.
    fn shows_pictures(&mut self, track: &Part) -> Result<bool> {
        let Some(media) = self.find(b"mdia", track.from, track.to)? else { return Ok(false) };
        let Some(kind) = self.find(b"hdlr", media.from, media.to)?.filter(|k| k.to - k.from >= 12) else { return Ok(false) };
        self.r.seek(SeekFrom::Start(kind.from + 8))?;
        let mut what = [0u8; 4];
        self.r.read_exact(&mut what)?;
        Ok(what == *b"vide")
    }
}

/// An MP4 file with a picture track. One that is still being written has no list of tracks yet and is none.
pub fn is_mp4_video<R: Read + Seek>(r: &mut R) -> Result<bool> {
    let end = r.seek(SeekFrom::End(0))?;
    let mut parts = Parts { r, left: PARTS };
    if !parts.at(0, end)?.is_some_and(|p| p.name == *b"ftyp") {
        return Ok(false);
    }
    let Some(tracks) = parts.find(b"moov", 0, end)? else { return Ok(false) };
    let mut at = tracks.from;
    while let Some(track) = parts.find(b"trak", at, tracks.to)? {
        if parts.shows_pictures(&track)? {
            return Ok(true);
        }
        at = track.to;
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn part(name: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat()
    }
    fn track(kind: &[u8; 4]) -> Vec<u8> {
        part(b"trak", &[part(b"tkhd", &[0; 84]), part(b"mdia", &[part(b"mdhd", &[0; 24]), part(b"hdlr", &[&[0; 8][..], kind, &[0; 12]].concat())].concat())].concat())
    }
    fn mp4(tracks: &[&[u8; 4]]) -> Vec<u8> {
        let list: Vec<u8> = tracks.iter().flat_map(|k| track(k)).collect();
        [part(b"ftyp", b"isom\0\0\x02\0"), part(b"mdat", &[7; 50]), part(b"moov", &list)].concat()
    }
    fn is(b: &[u8]) -> bool {
        is_mp4_video(&mut Cursor::new(b)).unwrap_or(false)
    }

    #[test]
    fn a_video_needs_a_picture_track() {
        assert!(is(&mp4(&[b"vide"])));
        assert!(is(&mp4(&[b"soun", b"vide"])));
        assert!(!is(&mp4(&[b"soun"])));
        assert!(!is(&mp4(&[])));
        assert!(!is(b"just words in a file called film.mp4"));
        assert!(!is(b""));
        // Still being written: the sound and pictures are there, the list of tracks isn't.
        assert!(!is(&[part(b"ftyp", b"isom\0\0\x02\0"), part(b"mdat", &[7; 50])].concat()));
        // "moov" and "vide" as words somewhere in the data don't count.
        assert!(!is(&[part(b"ftyp", b"isom"), part(b"mdat", b"moov trak hdlr 00000000vide")].concat()));
    }

    #[test]
    fn a_part_over_4_gb_is_stepped_over_without_reading_it() {
        /// Reads like a file with a hole of `hole` bytes at `at`, and counts what is read.
        struct Holed { data: Vec<u8>, at: u64, hole: u64, pos: u64, read: u64 }
        impl Read for Holed {
            fn read(&mut self, b: &mut [u8]) -> Result<usize> {
                assert!(self.pos <= self.at || self.pos >= self.at + self.hole, "read inside the big part");
                let i = (if self.pos >= self.at + self.hole { self.pos - self.hole } else { self.pos }) as usize;
                let n = b.len().min(self.data.len() - i);
                b[..n].copy_from_slice(&self.data[i..i + n]);
                self.pos += n as u64;
                self.read += n as u64;
                Ok(n)
            }
        }
        impl Seek for Holed {
            fn seek(&mut self, to: SeekFrom) -> Result<u64> {
                self.pos = match to {
                    SeekFrom::Start(n) => n,
                    SeekFrom::End(n) => (self.data.len() as u64 + self.hole).saturating_add_signed(n),
                    SeekFrom::Current(n) => self.pos.saturating_add_signed(n),
                };
                Ok(self.pos)
            }
        }
        let hole = 6u64 << 30;
        let head = [part(b"ftyp", b"isom"), [&1u32.to_be_bytes()[..], b"mdat", &(16 + hole).to_be_bytes()].concat()].concat();
        let at = head.len() as u64;
        let mut f = Holed { data: [head, part(b"moov", &track(b"vide"))].concat(), at, hole, pos: 0, read: 0 };
        assert!(is_mp4_video(&mut f).unwrap());
        assert!(f.read < 200, "{}", f.read);
    }

    #[test]
    fn damaged_files_always_get_an_answer() {
        let whole = mp4(&[b"soun", b"vide"]);
        for i in 0..whole.len() {
            is(&whole[..i]);
            for x in [0, 1, 0xff] {
                let mut odd = whole.clone();
                odd[i] = x;
                is(&odd);
            }
        }
    }
}
