//! Which rules say to ask first: they are never loosened by a clean-up, and never made a fact to make room. Plain helpers
//! on text.

use std::sync::LazyLock;

use regex::Regex;

/// Whether a line says to ask, draft or wait for a yes before something goes out, is paid or is deleted, or never to do
/// it: a clean-up may word it shorter, never take that away. Read sentence by sentence, so a long line that says "send"
/// in one place and "ask" in another isn't one.
pub fn asks_first(text: &str) -> bool {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"\b(ask|asks|asking|approv\w*|ok|okay|yes|confirm|confirms|confirmed|(?:without|after|their|his|her|clear|for|need|needs|get) confirmation|permission|consent|go-?ahead|sign-?off|says so|agrees?|agreed)\b",
        )
        .expect("asks")
    });
    static NEVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\b(never|don['’]t|do not|must not|without)\s+(\w+\s+){{0,2}}{ACTS}")).expect("never"));
    // "Show the draft before you send it."
    static SHOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\b(draft|show)\w*\b.*\bbefore\s+(\w+\s+){{0,2}}{ACTS}")).expect("shown"));
    // "When the user asks for a file, send it" is an order, not a check.
    static ORDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(user|owner|customer|he|she|they|you|someone)\s+asks?\s+(for|to|you|if|how|what|where|when|why)\b").expect("orders"));
    // Reading what came in sends nothing: "Read the customer's messages before you ask me something."
    static READS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(read|check|open|see)(s|ing)?\s+([\w'’]+\s+){0,3}(messages?|repl(?:y|ies)|e-?mails?)\b").expect("reads"));
    static END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[.!?;]\s|\n").expect("sentence ends"));
    let t = text.to_lowercase();
    let t = ORDER.replace_all(&t, " ");
    let t = READS.replace_all(&t, " ");
    END.split(&t).any(|x| ACT.is_match(x) && (ASK.is_match(x) || NEVER.is_match(x) || SHOWN.is_match(x)))
}

const ACTS: &str = r"\b(send|sends|sending|sent|post|posts|posting|posted|publish\w*|repl(?:y|ies|ying)|messag\w*|e-?mails?|pay|pays|paying|paid|payments?|spend|spending|buy|buying|purchas\w*|order|orders|ordering|delet\w*|remov\w*|submit\w*|transfer\w*|shar(?:e|es|ing)|quot(?:e|es|ing|ation|ations)|prices?|goes out|public|(?:force-?)?push\w*|deploy\w*|merg(?:e|es|ed|ing)|install\w*|curl|wget)\b";
static ACT: LazyLock<Regex> = LazyLock::new(|| Regex::new(ACTS).expect("acts"));

/// Whether the shorter words of such a line still say it, in one sentence or two.
pub fn still_asks(text: &str) -> bool {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(asks?|asking|approv\w*|ok|okay|yes|confirm\w*|permission|consent|go-?ahead|drafts?|drafted|drafting|sign-?off|says so|agrees?|agreed|decides?|chose|only|until|unless|without|never|don['’]t|do not)\b").expect("asks")
    });
    let t = text.to_lowercase();
    ACT.is_match(&t) && ASK.is_match(&t)
}
