//! Whether an uploaded recording really is the audio type its name says (mp3, m4a, wav, ogg, opus). Lengths come from
//! the file, so every read is checked.

/// How far into an mp3 the first sound frame may start after its ID3 tag (some recorders leave padding there).
const MP3_LEAD: usize = 64 * 1024;

/// Whether `b` is a recording of this extension.
pub fn looks_like_audio(ext: &str, b: &[u8]) -> bool {
    match ext {
        "mp3" => is_mp3(b),
        "m4a" => is_m4a(b),
        "wav" => b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE"),
        "ogg" => ogg_first_packet(b).is_some_and(|p| [&b"OpusHead"[..], b"\x01vorbis", b"\x7fFLAC", b"Speex   "].iter().any(|k| p.starts_with(k))),
        "opus" => ogg_first_packet(b).is_some_and(|p| p.starts_with(b"OpusHead")),
        _ => false,
    }
}

/// The start of an Ogg file's first packet, which names what is inside.
fn ogg_first_packet(b: &[u8]) -> Option<&[u8]> {
    if !b.starts_with(b"OggS") {
        return None;
    }
    b.get(27 + usize::from(*b.get(26)?)..)
}

/// An ID3 tag (if any), then MPEG layer 3 frames.
fn is_mp3(b: &[u8]) -> bool {
    let mut start = 0;
    // A file can carry more than one tag.
    while let Some(h) = b.get(start..start + 10).filter(|h| h.starts_with(b"ID3")) {
        // Seven bits a byte; a footer adds ten more bytes.
        let size = h[6..10].iter().fold(0usize, |n, x| (n << 7) | usize::from(x & 0x7f));
        start += 10 + size + if h[5] & 0x10 != 0 { 10 } else { 0 };
    }
    let end = b.len().min(start.saturating_add(MP3_LEAD));
    (start..end).any(|at| mp3_frames(b, at, at == start))
}

/// Whether frames follow each other from `at`. Right where the sound should start, a file that ends inside its first
/// frame counts too; anywhere else three in a row are asked for, so chance bytes don't pass.
fn mp3_frames(b: &[u8], mut at: usize, at_start: bool) -> bool {
    let mut kind = None;
    for n in 0..3 {
        if at >= b.len() {
            return n > 1 || (n == 1 && at_start);
        }
        let Some((k, len)) = b.get(at..at + 4).and_then(mp3_frame) else {
            // Nothing but a tag or padding after the last frame of a very short recording.
            return n > 0 && at_start && (b[at..].starts_with(b"TAG") || b[at..].iter().all(|x| *x == 0));
        };
        if *kind.get_or_insert(k) != k {
            return false;
        }
        at += len;
    }
    true
}

/// A layer 3 frame's header: its version and sample rate, and the frame's length.
fn mp3_frame(h: &[u8]) -> Option<((u8, u8), usize)> {
    const V1: [usize; 14] = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const V2: [usize; 14] = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const RATES: [usize; 3] = [44_100, 48_000, 32_000];
    let (version, layer) = ((h[1] >> 3) & 3, (h[1] >> 1) & 3);
    if h[0] != 0xff || h[1] & 0xe0 != 0xe0 || version == 1 || layer != 1 {
        return None;
    }
    let (bits, rate) = (usize::from(h[2] >> 4), (h[2] >> 2) & 3);
    let rate_hz = RATES.get(usize::from(rate))? / match version { 3 => 1, 2 => 2, _ => 4 };
    let kbps = *(if version == 3 { &V1 } else { &V2 }).get(bits.checked_sub(1)?)?;
    let len = (if version == 3 { 144 } else { 72 }) * kbps * 1000 / rate_hz + usize::from((h[2] >> 1) & 1);
    Some(((version, rate), len))
}

/// An MP4 file with a sound track. One with a picture track is a video, unless it calls itself M4A or M4B (chapter
/// pictures).
fn is_m4a(b: &[u8]) -> bool {
    if b.get(4..8) != Some(b"ftyp") {
        return false;
    }
    let Some(moov) = mp4_box(b, b"moov") else { return false };
    let (mut sound, mut picture) = (false, false);
    for (i, _) in moov.windows(4).enumerate().filter(|(_, w)| w == b"hdlr") {
        match moov.get(i + 12..i + 16) {
            Some(b"soun") => sound = true,
            Some(b"vide") => picture = true,
            _ => {}
        }
    }
    sound && (!picture || b.get(8..11) == Some(b"M4A") || b.get(8..11) == Some(b"M4B"))
}

/// The first top-level part named `name`, found by the parts' lengths.
fn mp4_box<'a>(b: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    let mut at = 0usize;
    loop {
        let head = b.get(at..at + 8)?;
        let size = match u32::from_be_bytes(head[..4].try_into().ok()?) {
            0 => b.len() - at,
            1 => usize::try_from(u64::from_be_bytes(b.get(at + 8..at + 16)?.try_into().ok()?)).ok()?,
            n => n as usize,
        };
        if size < 8 {
            return None;
        }
        let end = at.checked_add(size)?;
        if &head[4..] == name {
            return b.get(at..end);
        }
        at = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 128 kbit/s at 44.1 kHz: 417 bytes a frame.
    fn frame() -> Vec<u8> {
        let mut f = vec![0x55; 417];
        f[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x00]);
        f
    }
    fn id3(body: usize) -> Vec<u8> {
        [&b"ID3\x04\0\0"[..], &[0, 0, (body >> 7) as u8, (body & 0x7f) as u8], &vec![0; body]].concat()
    }
    fn mp4(brand: &[u8; 4], tracks: &[&[u8; 4]]) -> Vec<u8> {
        let part = |name: &[u8; 4], body: &[u8]| [&(body.len() as u32 + 8).to_be_bytes()[..], name, body].concat();
        let moov: Vec<u8> = tracks.iter().flat_map(|t| part(b"hdlr", &[&[0; 8][..], &t[..], &[0; 12]].concat())).collect();
        [part(b"ftyp", &[&brand[..], &[0; 4]].concat()), part(b"mdat", &[7; 50]), part(b"moov", &moov)].concat()
    }
    fn ogg(packet: &[u8]) -> Vec<u8> {
        [&b"OggS"[..], &[0; 22], &[1, packet.len() as u8], packet].concat()
    }

    #[test]
    fn mp3_with_and_without_a_tag() {
        let sound = frame().repeat(5);
        assert!(looks_like_audio("mp3", &sound));
        assert!(looks_like_audio("mp3", &[id3(300), sound.clone()].concat()));
        assert!(looks_like_audio("mp3", &[id3(300), id3(20), vec![0; 900], sound.clone()].concat()));
        assert!(looks_like_audio("mp3", &frame()));
        assert!(!looks_like_audio("mp3", b"just some words in a text file"));
        assert!(!looks_like_audio("mp3", &[id3(300), b"no sound here".to_vec()].concat()));
        assert!(!looks_like_audio("mp3", b"ID3"));
        // UTF-16 text starts with ff fe; AAC (ADTS) frames are not layer 3.
        assert!(!looks_like_audio("mp3", &[0xff, 0xfe, b'h', 0, b'i', 0]));
        assert!(!looks_like_audio("mp3", &[0xff, 0xf1, 0x50, 0x80].repeat(200)));
        // One lucky header in other bytes isn't a recording.
        assert!(!looks_like_audio("mp3", &[vec![1; 500], frame(), vec![1; 500]].concat()));
    }

    #[test]
    fn m4a_needs_a_sound_track_and_is_no_video() {
        assert!(looks_like_audio("m4a", &mp4(b"M4A ", &[b"soun"])));
        assert!(looks_like_audio("m4a", &mp4(b"mp42", &[b"soun"])));
        assert!(looks_like_audio("m4a", &mp4(b"M4A ", &[b"soun", b"vide"])));
        assert!(!looks_like_audio("m4a", &mp4(b"isom", &[b"soun", b"vide"])));
        assert!(!looks_like_audio("m4a", &mp4(b"heic", &[b"pict"])));
        assert!(!looks_like_audio("m4a", b"words, not sound"));
    }

    #[test]
    fn wav_ogg_and_opus() {
        assert!(looks_like_audio("wav", b"RIFF\x24\0\0\0WAVEfmt "));
        assert!(!looks_like_audio("wav", b"RIFF\x24\0\0\0WEBPVP8 "));
        assert!(looks_like_audio("ogg", &ogg(b"OpusHead\x01")));
        assert!(looks_like_audio("opus", &ogg(b"OpusHead\x01")));
        assert!(looks_like_audio("ogg", &ogg(b"\x01vorbis")));
        assert!(!looks_like_audio("opus", &ogg(b"\x01vorbis")));
        assert!(!looks_like_audio("ogg", &ogg(b"\x80theora")));
        assert!(!looks_like_audio("ogg", b"OggS"));
    }

    #[test]
    fn damaged_files_always_get_an_answer() {
        let samples = [("mp3", [id3(30), frame().repeat(3)].concat()), ("m4a", mp4(b"M4A ", &[b"soun"])), ("ogg", ogg(b"OpusHead\x01"))];
        for (ext, whole) in samples {
            for i in 0..whole.len() {
                looks_like_audio(ext, &whole[..i]);
                let mut odd = whole.clone();
                odd[i] = 0xff;
                looks_like_audio(ext, &odd);
            }
        }
    }
}
