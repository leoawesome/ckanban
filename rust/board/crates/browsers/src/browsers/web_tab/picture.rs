//! Which picture goes to the window, and when. Chrome's live pictures come up to 60 a second but only at the page's plain
//! size, soft on a sharp screen; one taken by itself is sharp and takes 30 to 65 ms. So a page that moves is shown live,
//! and one that stands still gets one clear picture.

use std::collections::VecDeque;
use std::time::Duration;

use tokio::time::Instant;

/// A page is still once nothing changed for this long.
const QUIET: Duration = Duration::from_millis(250);
/// Changes closer together than this are movement.
const MOVING: Duration = Duration::from_millis(150);
/// A change this soon after something the user did is shown at once.
const ANSWERS: Duration = Duration::from_millis(700);
/// How often a page that flips between two looks (a blinking cursor) gets a new clear picture.
const BLINK: Duration = Duration::from_secs(2);

/// What to do with a live picture.
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Frame {
    /// The same as the last one.
    Same,
    Show,
    /// Not shown: a clear picture comes instead.
    Clear,
}

#[derive(Default)]
pub struct Looks {
    last: Option<u64>,
    last_at: Option<Instant>,
    /// Looks the page had since the user last did something.
    known: VecDeque<u64>,
    /// The window shows a clear picture.
    clear: bool,
    clear_at: Option<Instant>,
    /// When the next clear picture is due.
    due: Option<Instant>,
    /// Nothing was seen to move since the last clear picture.
    quiet: bool,
    moved: bool,
}

impl Looks {
    /// Another page, size or window: everything counts as new, and a clear picture comes even if nothing moves.
    pub fn reset(&mut self, now: Instant) {
        *self = Looks { due: Some(now + QUIET), ..Looks::default() };
    }

    pub fn frame(&mut self, hash: u64, now: Instant, acted: Instant) -> Frame {
        if self.last == Some(hash) {
            return Frame::Same;
        }
        let near = |t: Instant, d: Duration| now.saturating_duration_since(t) < d;
        let moving = self.last_at.is_some_and(|t| near(t, MOVING)) || near(acted, ANSWERS);
        if near(acted, ANSWERS) {
            self.known.clear();
        }
        let seen = self.known.contains(&hash);
        self.quiet = false;
        self.last = Some(hash);
        self.last_at = Some(now);
        if !seen {
            if self.known.len() >= 4 {
                self.known.pop_front();
            }
            self.known.push_back(hash);
        }
        if self.clear && !moving {
            let at = if seen { self.clear_at.map_or(now, |t| (t + BLINK).max(now)) } else { now };
            self.due = Some(self.due.map_or(at, |d| d.min(at)));
            return Frame::Clear;
        }
        self.clear = false;
        self.due = Some(now + QUIET);
        Frame::Show
    }

    pub fn due(&self) -> Option<Instant> {
        self.due
    }

    /// Something was done, but nothing seemed to change: a clear picture tells.
    pub fn look(&mut self, now: Instant) {
        self.due.get_or_insert(now);
    }

    /// Whether the last clear picture followed something that moved (or a new page).
    pub fn moved(&self) -> bool {
        self.moved
    }

    /// A clear picture is being taken.
    pub fn taking(&mut self) {
        self.moved = !std::mem::replace(&mut self.quiet, true);
        self.due = None;
    }

    /// It came; false when the page moved meanwhile, so another follows once it is still.
    pub fn taken(&mut self, now: Instant) -> bool {
        if self.due.is_some() && !self.clear {
            return false;
        }
        self.clear = true;
        self.clear_at = Some(now);
        true
    }

    /// It didn't come: try again soon.
    pub fn missed(&mut self, now: Instant) {
        self.due = Some(now + Duration::from_secs(1));
    }
}

/// Width and height of a JPEG, from its header.
pub fn size(b: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2;
    while i + 9 < b.len() {
        if b[i] != 0xff {
            return None;
        }
        let (kind, len) = (b[i + 1], usize::from(b[i + 2]) << 8 | usize::from(b[i + 3]));
        if matches!(kind, 0xc0..=0xc3) {
            let at = |k: usize| u32::from(b[k]) << 8 | u32::from(b[k + 1]);
            return Some((at(i + 7), at(i + 5)));
        }
        i += 2 + len;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_moving_page_is_live_and_a_still_one_clear() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut l = Looks::default();
        l.reset(t);
        // A page that never moves still gets its picture.
        assert_eq!(l.due(), Some(ms(250)));
        // The user scrolls: every change goes out as it comes, and the clear one waits for the end.
        let acted = ms(1000);
        for i in 0..10 {
            assert_eq!(l.frame(i, ms(1010 + i * 16), acted), Frame::Show);
            assert_eq!(l.due(), Some(ms(1010 + i * 16 + 250)));
        }
        assert_eq!(l.frame(9, ms(1200), acted), Frame::Same);
        l.taking();
        assert!(l.taken(ms(1500)));
        assert_eq!(l.due(), None);
        // The page moved while it was taken: that one is thrown away.
        assert_eq!(l.frame(20, ms(1550), acted), Frame::Show);
        l.taking();
        assert_eq!(l.frame(21, ms(1600), acted), Frame::Show);
        assert!(!l.taken(ms(1620)));
        assert_eq!(l.due(), Some(ms(1850)));
    }

    #[test]
    fn a_blinking_cursor_does_not_flicker() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut l = Looks::default();
        assert_eq!(l.frame(1, ms(0), t), Frame::Show);
        l.taking();
        assert!(l.taken(ms(300)));
        // The first blink is something new: a clear picture at once, never a soft one.
        assert_eq!(l.frame(2, ms(1000), t), Frame::Clear);
        assert_eq!(l.due(), Some(ms(1000)));
        l.taking();
        assert!(l.taken(ms(1050)));
        // From then on both looks are known: one picture in two seconds.
        for i in 0..4 {
            assert_eq!(l.frame(1 + i % 2, ms(1500 + i * 500), t), Frame::Clear);
            assert_eq!(l.due(), Some(ms(3050)));
        }
        l.taking();
        assert!(l.taken(ms(3100)));
        // Something else on the page changes: at once again.
        assert_eq!(l.frame(7, ms(3500), t), Frame::Clear);
        assert_eq!(l.due(), Some(ms(3500)));
        // It keeps moving: live.
        assert_eq!(l.frame(8, ms(3516), t), Frame::Show);
    }

    #[test]
    fn jpeg_size() {
        let mut b = vec![0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 17, 8, 3, 0x20, 5, 0x00];
        b.extend([0; 12]);
        assert_eq!(size(&b), Some((1280, 800)));
        assert_eq!(size(b"\xff\xd8"), None);
        assert_eq!(size(b"not a picture at all"), None);
    }
}
