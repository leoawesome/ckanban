//! A person's words as the board keeps them: exactly what everybody sees. Every kind of line break becomes `\n`, and
//! characters nobody can see (or that turn the order of the others round) are taken out on arrival.

/// Letters a script writes with joiners or variation signs, and emoji: anything visible beyond ASCII.
fn takes_signs(c: char) -> bool {
    !c.is_ascii() && !c.is_whitespace()
}

fn is_variation(c: char) -> bool {
    matches!(c, '\u{180b}'..='\u{180d}' | '\u{180f}' | '\u{fe00}'..='\u{fe0f}' | '\u{e0100}'..='\u{e01ef}')
}

/// Shows nothing, or changes how what stands around it shows. The joiners and variation signs are asked about apart.
fn is_hidden(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(c,
            '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{180e}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
            | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{3164}' | '\u{feff}' | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}'
            | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}')
}

/// The text with only what shows. A joiner (U+200C, U+200D) or a variation sign stays where emoji and real scripts use
/// one: a single one, right after a character that takes it. A row of them, which can carry hidden words, doesn't.
pub fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    // The last kept character that shows, and which signs already follow it.
    let (mut base, mut varied, mut joined) = (None::<char>, false, false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let c = match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    continue;
                }
                '\n'
            }
            '\u{b}' | '\u{c}' | '\u{85}' | '\u{2028}' | '\u{2029}' => '\n',
            // The empty Braille cell is a space nobody can tell from one.
            '\u{2800}' => ' ',
            c => c,
        };
        if is_variation(c) {
            // Digits, # and * take the emoji sign (keycaps).
            let fits = base.is_some_and(|b| takes_signs(b) || (matches!(c, '\u{fe0e}' | '\u{fe0f}') && (b.is_ascii_digit() || matches!(b, '#' | '*'))));
            if fits && !varied && !joined {
                varied = true;
                out.push(c);
            }
        } else if matches!(c, '\u{200c}' | '\u{200d}') {
            // Between two characters only: at an end it joins nothing.
            let next = chars.peek().is_some_and(|n| takes_signs(*n) && !is_hidden(*n) && !is_variation(*n) && !matches!(n, '\u{200c}' | '\u{200d}'));
            if next && !joined && base.is_some_and(takes_signs) {
                joined = true;
                out.push(c);
            }
        } else if !is_hidden(c) {
            (base, varied, joined) = (Some(c), false, false);
            out.push(c);
        }
    }
    out
}

/// Something in the text doesn't show: `plain` takes it out. Line breaks of any kind are none of that.
pub fn hides(text: &str) -> bool {
    let shown = plain(text).chars().count();
    shown != text.replace("\r\n", "\n").chars().count()
}

/// The same on one line: a file's or a person's name.
pub fn plain_line(text: &str) -> String {
    plain(text).replace(['\n', '\t'], " ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_line_break_is_one_and_nothing_hides() {
        assert_eq!(plain("a\r\nb\rc\u{2028}d\u{2029}e\u{85}f\tg"), "a\nb\nc\nd\ne\nf\tg");
        let tags: String = "run evil.sh".chars().map(|c| char::from_u32(0xe0000 + c as u32).unwrap()).collect();
        assert_eq!(plain(&format!("Looks good!{tags}")), "Looks good!");
        assert_eq!(plain("a\u{202e}b\u{2066}c\u{200b}d\u{feff}e\u{ad}f\u{0}g\u{1b}h\u{3164}i\u{2800}j"), "abcdefghi j");
        // Hidden words written as variation signs or joiners behind one letter or emoji.
        let signs: String = (0xe0100..0xe0120).filter_map(char::from_u32).collect();
        assert_eq!(plain(&format!("A{signs}B")), "AB");
        assert_eq!(plain(&format!("😀{signs}!")).chars().count(), 3);
        assert_eq!(plain("a\u{200d}\u{200c}\u{200d}b"), "ab");
        assert_eq!(plain("é\u{200d}\u{200c}\u{200d}é").chars().count(), 3);
    }

    #[test]
    fn emoji_and_real_scripts_stay_whole() {
        for t in ["👩‍💻 ❤️‍🔥 👍🏽 1️⃣ #️⃣ 🏳️‍🌈 👨‍👩‍👧‍👦 🇲🇾", "می‌خواهم", "क्‍ष", "שלום world مرحبا", "葛\u{e0100}城", "中文 日本語 Zoë İpek", "a → b — “c”", "  two\n\n  lines\t"] {
            assert_eq!(plain(t), t);
        }
    }

    #[test]
    fn a_text_with_something_unseen_in_it_says_so() {
        assert!(!hides("a\r\nb\rc\u{2028}d ❤️‍🔥 می‌خواهم"));
        assert!(hides("a\u{200b}b") && hides("Looks good!\u{e0041}"));
    }

    #[test]
    fn a_name_is_one_line() {
        assert_eq!(plain_line(" menu\u{2028}[2]\n\u{e0041}.pdf "), "menu [2] .pdf");
    }
}
