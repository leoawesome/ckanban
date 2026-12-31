//! What a reply asks of the user, for the Inbox's rows (`GET /api/inbox`, `ask`). The page answers the same for the
//! Need me cards (`web/src/lib/askLine.ts`): change both, and their shared cases in `test/fixtures/ask-line.json`.

use super::text::js_trim;

const MAX: usize = 200;

/// At most `MAX` characters, the last one "…" when something was left out.
pub(super) fn cut(text: &str) -> String {
    crate::runs::result::cut(text, MAX)
}

/// A reply without the run's own result line, which is never shown.
pub fn without_result(text: &str) -> String {
    text.split('\n').filter(|l| !l.contains("CKANBAN_RESULT:")).collect::<Vec<_>>().join("\n")
}

fn cjk(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{ac00}'..='\u{d7af}')
}

/// A list item or a heading: its own paragraph.
fn starts_block(line: &str) -> bool {
    let Some((mark, _)) = line.split_once(' ') else { return false };
    matches!(mark, "-" | "+" | "*")
        || mark.bytes().all(|b| b == b'#')
        || mark.strip_suffix(['.', ')']).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The reply's paragraphs without code blocks and quotes: bold text never crosses from one to the next.
fn blocks(md: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut now: Vec<&str> = Vec::new();
    let mut fence: Option<char> = None;
    let end = |now: &mut Vec<&str>, out: &mut Vec<String>| {
        if !now.is_empty() {
            out.push(now.join(" "));
            now.clear();
        }
    };
    for raw in md.split('\n') {
        let line = js_trim(raw);
        let mark = if line.starts_with("```") { Some('`') } else if line.starts_with("~~~") { Some('~') } else { None };
        if fence.is_some() {
            if mark == fence {
                fence = None;
            }
            continue;
        }
        if mark.is_some() || line.is_empty() || line.starts_with('>') {
            end(&mut now, &mut out);
            fence = mark;
            continue;
        }
        if starts_block(line) {
            end(&mut now, &mut out);
        }
        now.push(line);
    }
    end(&mut now, &mut out);
    out
}

/// Without links' addresses and the marks for bold, italic, code and strikethrough.
fn plain(md: &str) -> String {
    let mut out = String::new();
    let mut rest = md;
    while let Some(i) = rest.find('[') {
        let link = rest[i + 1..].find(']').and_then(|n| {
            let after = &rest[i + 1 + n + 1..];
            let addr = after.strip_prefix('(')?;
            Some((&rest[i + 1..i + 1 + n], &addr[addr.find(')')? + 1..]))
        });
        match link {
            Some((words, after)) => {
                out.push_str(rest[..i].strip_suffix('!').unwrap_or(&rest[..i]));
                out.push_str(words);
                rest = after;
            }
            None => {
                out.push_str(&rest[..=i]);
                rest = &rest[i + 1..];
            }
        }
    }
    out.push_str(rest);
    out.retain(|c| !matches!(c, '*' | '`' | '~'));
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// One paragraph as `plain_line` writes it.
fn plain_line_of(b: &str) -> String {
    let mark = b.split_once(' ').filter(|(m, _)| matches!(*m, "-" | "+" | "*") || (!m.is_empty() && m.bytes().all(|c| c == b'#')));
    plain(mark.map_or(b, |(_, rest)| rest))
}

/// The whole reply as one plain line: no code blocks, quotes, heading marks or bullets.
pub(super) fn plain_line(md: &str) -> String {
    blocks(md).iter().map(|b| plain_line_of(b)).filter(|b| !b.is_empty()).collect::<Vec<_>>().join(" ")
}

/// The reply as one plain line without the sentence `ask_line` finds in it; None when it finds none. A bold part inside a
/// sentence stays, or the sentence would lose its words.
pub(super) fn without_ask(md: &str) -> Option<String> {
    let ask = ask_whole(md)?;
    let end = |c: char| matches!(c, '.' | '!' | '?' | '…' | '。' | '！' | '？');
    let parts: Vec<String> = blocks(md).iter().map(|b| plain_line_of(b)).collect();
    let mut out = parts.clone();
    if let Some((n, i)) = parts.iter().enumerate().rev().find_map(|(n, p)| Some((n, p.rfind(&ask)?))) {
        let (before, after) = (parts[n][..i].trim_end(), &parts[n][i + ask.len()..]);
        let closed = ask.ends_with(end) || after.is_empty() || after.starts_with(end);
        if closed && (before.is_empty() || before.ends_with(end) || before.ends_with([':', '：'])) {
            out[n] = format!("{before} {}", after.trim_start_matches(end).trim_start()).trim().to_string();
        }
    }
    Some(out.into_iter().filter(|b| !b.is_empty()).collect::<Vec<_>>().join(" "))
}

/// The first sentence of a reply's first words, without heading marks and the like; a heading alone is passed over.
/// A dot ends it only before a space and no small letter, so "e.g. pink", "1.50" and a list's "1." don't.
pub(super) fn first_sentence(md: &str) -> String {
    let all = blocks(md);
    let line = |b: &String| Some(plain_line(b)).filter(|x| !x.is_empty());
    let text = all.iter().filter(|b| !b.starts_with('#')).find_map(line).or_else(|| all.iter().find_map(line)).unwrap_or_default();
    let c: Vec<(usize, char)> = text.char_indices().collect();
    for (n, (_, x)) in c.iter().enumerate() {
        let wide = matches!(x, '。' | '！' | '？');
        if !wide && !matches!(x, '.' | '!' | '?' | '…') {
            continue;
        }
        let end = n + 1 + c[n + 1..].iter().take_while(|(_, y)| matches!(y, '.' | '!' | '?' | '"' | '\'' | ')' | '”' | '’' | '」')).count();
        let ends = wide || c.get(end).is_none_or(|(_, y)| *y == ' ') && !c.get(end + 1).is_some_and(|(_, y)| y.is_lowercase());
        let number = *x == '.' && c[..n].iter().all(|(_, y)| y.is_ascii_digit());
        if ends && !number {
            return text[..c.get(end).map_or(text.len(), |(i, _)| *i)].to_string();
        }
    }
    text
}

/// Whether a sentence is a question, also with a bracket or a quote mark after its "?".
pub(super) fn is_question(s: &str) -> bool {
    s.trim_end_matches([')', '"', '\'', '”', '’', ']', '）', '」']).ends_with(['?', '？'])
}

/// Three words or more; Chinese and the like have no spaces, so two of their letters count as a word.
fn long_enough(s: &str) -> bool {
    let words = s.split(' ').count();
    let cjk = s.chars().filter(|c| cjk(*c)).count();
    words + cjk / 2 >= 4 || (cjk == 0 && words >= 3)
}

fn run(c: &[char], i: usize) -> usize {
    c[i..].iter().take_while(|x| **x == '`').count()
}

/// Past the code that starts at `i`, or past its marks when it never ends.
fn code(c: &[char], i: usize) -> usize {
    let n = run(c, i);
    let mut j = i + n;
    while j < c.len() {
        let m = run(c, j);
        j += m.max(1);
        if m == n {
            return j;
        }
    }
    i + n
}

/// The bold texts of one paragraph, with a "?" or ":" that follows right after the bold.
fn bolds(block: &str) -> Vec<String> {
    let c: Vec<char> = block.chars().collect();
    let pair = |i: usize| matches!(c[i], '*' | '_') && c.get(i + 1) == Some(&c[i]);
    let mut out = Vec::new();
    // A mark that never closes isn't tried again, so a long reply full of stars stays quick.
    let mut open: Vec<char> = Vec::new();
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '\\' => i += 2,
            '`' => i = code(&c, i),
            m if pair(i) && !open.contains(&m) && c.get(i + 2).is_some_and(|x| *x != ' ') => {
                let mut j = i + 2;
                while j < c.len() && !(pair(j) && c[j] == m && c[j - 1] != ' ') {
                    j = match c[j] {
                        '\\' => j + 2,
                        '`' => code(&c, j),
                        _ => j + 1,
                    };
                }
                if j >= c.len() {
                    open.push(m);
                    i += 2;
                    continue;
                }
                let mut text = plain(&c[i + 2..j].iter().collect::<String>());
                while c.get(j) == Some(&m) {
                    j += 1;
                }
                if let Some(x @ ('?' | '？' | ':' | '：')) = c.get(j) {
                    text.push(*x);
                }
                out.push(text);
                i = j;
            }
            _ => i += 1,
        }
    }
    out
}

/// The bold sentence of a reply that says what the user must do: the last one that is a question, else the last one.
/// Left out: code blocks, quotes, bold under three words and labels ("What I need:"). None when nothing fits.
pub fn ask_line(md: &str) -> Option<String> {
    ask_whole(md).map(|a| cut(&a))
}

/// `ask_line`, however long.
fn ask_whole(md: &str) -> Option<String> {
    let mut all: Vec<String> = blocks(md).iter().flat_map(|b| bolds(b)).filter(|s| long_enough(s) && !s.ends_with([':', '：'])).collect();
    let at = all.iter().rposition(|s| is_question(s)).or(all.len().checked_sub(1))?;
    Some(all.swap_remove(at))
}

/// The last sentence that ends in a question mark, bold or not; a "?" inside a web address is none.
fn question(md: &str) -> Option<String> {
    blocks(md).iter().rev().find_map(|b| {
        let c: Vec<char> = plain_line_of(b).chars().collect();
        let ends = |i: usize| {
            let next = c[i + 1..].iter().find(|x| !matches!(x, ')' | '"' | '\'' | '”' | '’' | ']' | '）' | '」' | '?' | '？'));
            matches!(c[i], '。' | '！' | '？') || matches!(c[i], '.' | '!' | '?' | '…') && next.is_none_or(|x| *x == ' ')
        };
        let at = (0..c.len()).rev().find(|&i| matches!(c[i], '?' | '？') && ends(i))?;
        let from = (0..at).rev().find(|&i| ends(i)).map_or(0, |i| i + 1);
        Some(cut(c[from..=at].iter().collect::<String>().trim_start_matches([' ', ')', '"', '\'', '”', '’', '?', '？'])))
    })
}

/// Whether a reply has a question in it, bold or not.
pub(super) fn asks_question(md: &str) -> bool {
    question(md).is_some()
}

/// What a reply asks the user, marked in bold (`ask_line`) or only in its words.
pub(super) fn asked(md: &str) -> Option<String> {
    ask_line(md).or_else(|| question(md))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn the_ask_of_a_reply_as_the_page_reads_it() {
        let v: Value = serde_json::from_str(include_str!("../../../../../../test/fixtures/ask-line.json")).unwrap();
        for c in v["cases"].as_array().unwrap() {
            assert_eq!(ask_line(c[1].as_str().unwrap()).as_deref(), c[2].as_str(), "{}", c[0]);
        }
        assert_eq!(ask_line(&format!("**Shall I {}?**", "🎂".repeat(300))).unwrap().chars().count(), 200);
    }

    #[test]
    fn a_question_without_bold() {
        for (md, asks) in [
            ("No answer yet. Shall I write to the owner? I'd wait.", Some("Shall I write to the owner?")),
            ("还没有回复。要我再问一次吗？", Some("要我再问一次吗？")),
            ("Two left. Red? Or blue (the light one?)", Some("Or blue (the light one?")),
            ("**Pay the baker today.** Or shall I?", Some("Pay the baker today.")),
            ("See https://x.example/?a=b and [the page](https://x.example/a?b).", None),
            ("> Can you come?\n\nThe baker wrote that.", None),
            ("```\na ? b\n```\nI look again at noon.", None),
        ] {
            assert_eq!(asked(md).as_deref(), asks, "{md}");
        }
    }

    #[test]
    fn the_first_sentence_of_a_reply() {
        for (md, first) in [
            ("The gift cards work with 15, 25 and 50 euro. The page has buttons.", "The gift cards work with 15, 25 and 50 euro."),
            ("## Result\n\nIt **works**! See `a.ts`.", "It works!"),
            ("## Only this", "Only this"),
            ("It costs 1.50 euro, e.g. for one (or two.) Then more.", "It costs 1.50 euro, e.g. for one (or two.)"),
            ("Two things are left:\n- The login\n- The price", "Two things are left:"),
            ("1. First the oven. Then the shop.", "1. First the oven."),
            ("做好了。请看一下。", "做好了。"),
            ("```\ncode. More\n```", ""),
        ] {
            assert_eq!(first_sentence(md), first, "{md}");
        }
    }

    #[test]
    fn a_long_ask_ends_in_a_mark_and_one_that_fits_stays_whole() {
        let bold = |n: usize| ask_line(&format!("**Shall I {}**", "字".repeat(n - 8))).unwrap();
        assert_eq!(bold(200), format!("Shall I {}", "字".repeat(192)));
        assert_eq!(bold(201), format!("Shall I {}…", "字".repeat(191)));
    }
}
