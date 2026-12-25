//! Hiding saved secrets in answers, as Bun does:
//! - `maskSavedJson` (`src/integrations/board-keys.ts`): every JSON answer Bun sends goes through it; each secret the
//!   pass store holds is replaced (in its JSON-escaped form) by `***`.
//! - `maskText` (`src/integrations/passes.ts`) and `maskSecrets` (`src/integrations/mcp.ts`): a pass's error text,
//!   with known secrets and anything that looks like one hidden.
//!
//! JS strings count UTF-16 units: `length` checks here do the same.

use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::Value;

/// `s.length` in JS.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `savedSecrets`: every secret of the pass store (keys and tokens of every board) at least 8 long, longest first.
pub fn saved_secrets(passes: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in passes {
        for s in [ptr(p, "secret"), ptr(p, "tokens/access"), ptr(p, "tokens/refresh"), ptr(p, "oauth/clientSecret")].into_iter().chain(header_values(p)) {
            if let Some(s) = s.filter(|s| js_len(s) >= 8)
                && !out.iter().any(|x| x == s)
            {
                out.push(s.to_string());
            }
        }
    }
    // Stable, like Array.prototype.sort: equal lengths keep their first-seen order.
    out.sort_by_key(|s| std::cmp::Reverse(js_len(s)));
    out
}

/// `Passes.secrets()`: the same values at least 6 long, duplicates kept, in store order (maskText sorts them).
pub fn pass_secrets(passes: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for p in passes {
        for s in [ptr(p, "secret"), ptr(p, "tokens/access"), ptr(p, "tokens/refresh"), ptr(p, "oauth/clientSecret")].into_iter().chain(header_values(p)) {
            if let Some(s) = s.filter(|s| js_len(s) >= 6) {
                out.push(s.to_string());
            }
        }
    }
    out
}

/// A connection's saved extra headers (moved from a board's own tools): secrets too.
fn header_values(p: &Value) -> impl Iterator<Item = Option<&str>> {
    p.get("headers").and_then(Value::as_object).into_iter().flat_map(|m| m.values().map(Value::as_str))
}

fn ptr<'a>(p: &'a Value, path: &str) -> Option<&'a str> {
    p.pointer(&format!("/{path}")).and_then(Value::as_str)
}

/// `maskSavedJson`: each secret, as it appears inside a JSON string, becomes `***`. Field names stay: a saved word that
/// is one (`keyCards`) would take the field away from the page. A text that isn't JSON is masked whole.
pub fn mask_saved_json(secrets: &[String], json: &str) -> String {
    let forms: Vec<String> = secrets
        .iter()
        .map(|s| {
            let quoted = serde_json::to_string(s).unwrap_or_default();
            quoted[1..quoted.len() - 1].to_string()
        })
        .filter(|f| json.contains(f.as_str()))
        .collect();
    // Mostly: no saved secret in it.
    if forms.is_empty() {
        return json.to_string();
    }
    let hide = |t: &str| forms.iter().fold(t.to_string(), |t, f| if t.contains(f.as_str()) { t.replace(f.as_str(), "***") } else { t });
    if serde_json::from_str::<serde::de::IgnoredAny>(json).is_err() {
        return hide(json);
    }
    let b = json.as_bytes();
    let mut out = String::with_capacity(json.len());
    let (mut i, mut copied) = (0, 0);
    while i < b.len() {
        if b[i] != b'"' {
            i += 1;
            continue;
        }
        let from = i + 1;
        i = from;
        while b[i] != b'"' {
            i += if b[i] == b'\\' { 2 } else { 1 };
        }
        let to = i;
        i += 1;
        // In JSON only a field name has a colon behind it.
        if b[i..].iter().find(|c| !c.is_ascii_whitespace()) != Some(&b':') {
            out.push_str(&hide(&json[copied..from]));
            out.push_str(&hide(&json[from..to]));
        } else {
            out.push_str(&hide(&json[copied..from]));
            out.push_str(&json[from..to]);
        }
        copied = to;
    }
    out.push_str(&hide(&json[copied..]));
    out
}

/// JS's `\s` (WhiteSpace and LineTerminator): Rust's Unicode `\s` adds U+0085 and lacks U+FEFF.
const JS_S: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn re(pattern: &str) -> Regex {
    Regex::new(&pattern.replace("{S}", JS_S)).expect("valid pattern")
}

static BEARER: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(?-u:\b)((?-u:bearer|basic|token))[{S}]+(?-u:[A-Za-z0-9._~+/=\-]){12,}"));
static NAMED: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)("?(?-u:access_token|refresh_token|api_key|apikey|client_secret|password|secret)"?[{S}]*[:=][{S}]*"?)[^"{S},}]+"#)
});
static SECRET: LazyLock<Regex> = LazyLock::new(|| re(r"(?i-u)key|token|secret|pass|auth|sig|cred|bearer"));
static QUERY: LazyLock<Regex> = LazyLock::new(|| re(r"([?&])([^=&{S}]+)=([^&{S}]*)"));
static FLAG: LazyLock<Regex> = LazyLock::new(|| re(r"(^|[{S}])(--?(?-u:[\w\-])+)(=|[{S}]+)([^{S}]+)"));
static PAIR: LazyLock<Regex> = LazyLock::new(|| re(r"(^|[{S}])([A-Za-z_][A-Za-z0-9_]*)=([^{S}]+)"));

/// `maskText(text, secrets)`.
pub fn mask_text(text: &str, secrets: &[String]) -> String {
    let mut sorted: Vec<&String> = secrets.iter().collect();
    sorted.sort_by_key(|s| std::cmp::Reverse(js_len(s)));
    let mut out = text.to_string();
    for s in sorted {
        out = out.replace(s.as_str(), "***");
    }
    let out = BEARER.replace_all(&out, "$1 ***").into_owned();
    let out = NAMED.replace_all(&out, "$1***").into_owned();
    mask_secrets(&out)
}

/// `maskSecrets`: values of secret-looking query params, --flags and KEY=VALUE pairs.
pub fn mask_secrets(s: &str) -> String {
    let s = QUERY.replace_all(s, |c: &Captures| {
        if SECRET.is_match(&c[2]) { format!("{}{}=***", &c[1], &c[2]) } else { c[0].to_string() }
    });
    let s = mask_flags(&s);
    PAIR.replace_all(&s, |c: &Captures| if SECRET.is_match(&c[2]) { format!("{}{}=***", &c[1], &c[2]) } else { c[0].to_string() })
        .into_owned()
}

/// An address as runs may see it: secret-looking query values (`?api_key=`, `token=`...) and a password in it hidden.
pub fn mask_url(url: &str) -> String {
    let s = mask_secrets(url);
    match url::Url::parse(&s) {
        Ok(mut u) if u.password().is_some() => {
            let _ = u.set_password(Some("***"));
            u.to_string()
        }
        _ => s,
    }
}

/// `/(^|\s)(--?[\w-]+)(=|\s+)(?!-)(\S+)/g` without look-ahead: a match whose value starts with `-` is no match at
/// that start (no shorter flag or gap can match there either), so the search goes on one character later.
fn mask_flags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut copied = 0;
    let mut at = 0;
    while at <= s.len() {
        let Some(c) = FLAG.captures_at(s, at) else { break };
        let m = c.get(0).unwrap();
        if c[4].starts_with('-') {
            at = m.start() + s[m.start()..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        out.push_str(&s[copied..m.start()]);
        if SECRET.is_match(&c[2]) {
            out.push_str(&format!("{}{}{}***", &c[1], &c[2], &c[3]));
        } else {
            out.push_str(m.as_str());
        }
        copied = m.end();
        at = if m.end() > m.start() { m.end() } else { m.end() + 1 };
    }
    out.push_str(&s[copied..]);
    out
}

// ---- what a colleague sees on the share port ----

/// Keys that show by their shape, wherever they stand.
static SHAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|[^A-Za-z0-9])(?:",
        r"sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9+/=]{8,}",
        r"|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}",
        r"|xox[a-z]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{16,}",
        r"|ck[bt]_[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{16,}|shp[a-z]{2}_[a-fA-F0-9]{16,}",
        r"|dop_v1_[a-f0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}|ph[xc]_[A-Za-z0-9]{20,}|AGE-SECRET-KEY-[A-Z0-9]{16,}",
        r"|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?",
        r")"
    ))
    .unwrap()
});
/// The first part of such a key where a text was cut.
static SHAPE_CUT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(^|[^A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{4,}|[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|AKIA|ASIA[0-9A-Z]{2,}|AIza|ya29\.|ck[bt]_|npm_|hf_|pypi-|shp[a-z]{2}_|dop_v1_|AGE-SECRET-KEY-|eyJ[A-Za-z0-9_-]{4,})[A-Za-z0-9_.-]*(…|\.\.\.|$)").unwrap()
});
/// `PAYMENT_KEY=abc123` also after a quote, a bracket or `;`, and with a quoted value that holds spaces.
static ENV_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"((?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9]+_)*(?i-u:key|token|secret|pass|passwd|password|passphrase|credentials?|pat|dsn)(?:_[A-Za-z0-9]+)*=)(\\?"[^"\n]*"?|\\?'[^'\n]*'?|[^\s"',;)}\]]+)"#).unwrap()
});
/// `apiKey: "a1b2c3..."`, `"authToken": '...'`.
static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"((?i-u:key|token|secret|password|passwd|passphrase|credentials?)\\?["'`]?\s*(?::\s*[A-Za-z_][A-Za-z0-9_<>|\[\] ]{0,40}=|:|=>|=)\s*\\?["'`])([^\s"'`\\]{8,})"#).unwrap()
});
static URL_PASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://[^\s/:@]*:)[^\s/@]+@").unwrap());
static PEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|\z)").unwrap());
static PEM_BEGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY").unwrap());
static PEM_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----").unwrap());
/// A line of a key's body, when neither its first nor its last line is in the text.
static PEM_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^([ \t+>-]*)([A-Za-z0-9+/]{64}|[A-Za-z0-9+/]{70}|[A-Za-z0-9+/]{76})(\r?)$").unwrap());
/// A field whose value is a secret by its name (`{"api_key": "abc"}` taken apart).
static SECRET_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:.*[_-])?(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|private[_-]?key|(?:access|refresh|auth|bearer|session|api|id)[_-]?token|token|credentials?|authorization|cookie)$").unwrap()
});

/// More shapes, beside the ones above.
static MORE_SHAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|[^A-Za-z0-9])(?:",
        r"lin_(?:api|oauth)_[A-Za-z0-9]{8,}|ntn_[A-Za-z0-9]{16,}|secret_[A-Za-z0-9]{40,}|sbp_[A-Za-z0-9_]{16,}|sb_secret_[A-Za-z0-9_-]{8,}",
        r"|vc[a-z]_[A-Za-z0-9]{16,}|dckr_[a-z]{3}_[A-Za-z0-9_-]{8,}|cf(?:ut|at|k)_[A-Za-z0-9_-]{16,}|v1\.0-[a-f0-9]{16,}-[a-f0-9]{16,}|eyJhIjoi[A-Za-z0-9+/=_-]{16,}",
        r"|(?:bot)?[0-9]{8,12}:[A-Za-z0-9_-]{30,}",
        r"|xai-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{16,}|r8_[A-Za-z0-9]{16,}|pplx-[A-Za-z0-9]{16,}|nvapi-[A-Za-z0-9_-]{16,}|tskey-[a-z]+-[A-Za-z0-9-]{8,}",
        r"|figd_[A-Za-z0-9_-]{16,}|glsa_[A-Za-z0-9_]{16,}|sntry[su]_[A-Za-z0-9+/=_-]{16,}|rubygems_[a-f0-9]{16,}|ATATT3[A-Za-z0-9_=-]{16,}|gl(?:rt|dt|ptt|cbt|ft|soat)-[A-Za-z0-9_-]{12,}",
        r"|dp\.(?:pt|st|ct|sa)\.[A-Za-z0-9._-]{16,}|pscale_(?:tkn|pw|oauth)_[A-Za-z0-9._-]{8,}|re_[A-Za-z0-9]{6,}_[A-Za-z0-9]{12,}|SK[0-9a-f]{32}|key-[0-9a-f]{32}",
        r")"
    ))
    .unwrap()
});
/// The first part of such a key where a text was cut, or at its end. The second list is of beginnings that ordinary
/// words have too: only before a cut's mark, or for a text that still grows.
static MORE_CUT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|[^A-Za-z0-9])(?:(?:lin_(?:api|oauth)|ntn|sbp|sb_secret|vc[a-z]|dckr_[a-z]{3}|cf(?:ut|at|k)|gsk|figd|glsa|sntry[su]|rubygems|pscale_(?:tkn|pw|oauth))_|(?:xai|pplx|nvapi|tskey|gl(?:rt|dt|ptt|cbt|ft|soat))-|eyJhIjoi|ATATT3|dp\.(?:pt|st|ct|sa)\.)",
        r"([A-Za-z0-9+/=_.-]*?)(…|\.\.\.|$)"
    ))
    .unwrap()
});
static GROWING_CUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|[^A-Za-z0-9])(?:secret_[A-Za-z0-9]*|(?:bot)?[0-9]{8,12}:[A-Za-z0-9_-]*|SK[0-9a-f]+|key-[0-9a-f]+|re_[A-Za-z0-9_]+|r8_[A-Za-z0-9]*|v1\.0-[a-f0-9-]*)(…|$)").unwrap());
/// An address that is a key itself.
static HOOKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"((?:hooks\.slack\.com/(?:services|workflows|triggers)|discord(?:app)?\.com/api/(?:v[0-9]+/)?webhooks)/)[^\s"'<>`)\]\\]+"#).unwrap());
/// `token: x`, `X-Api-Key: x`, `_authToken=x`: the name, what stands between, the value. `named_value` decides.
static VALUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?i-u:key|token|secret|passwd|password|passphrase|credentials?|auth))(\\?["'`]?[ \t]*[:=][ \t]*\\?["'`]?)([^\s"'`\\,;<>()\[\]{}…=][^\s"'`\\,;<>()\[\]{}…]*)(…?)"#).unwrap()
});
/// `machine x login me password y` of a `.netrc`, on one line or several; and its password line alone.
static NETRC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(\b(?:machine\s+\S+|default)\s+(?:login\s+\S+\s+)?(?:account\s+\S+\s+)?password\s+)\S+").unwrap());
static NETRC_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?im)^([ \t+-]*(?:login[ \t]+\S+[ \t]+)?password[ \t]+)(\S*[0-9]\S*)[ \t]*$").unwrap());
/// The passes the board gives its own helpers.
static BOARD_PASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(CKANBAN_(?:HUDDLE_AGENT|QUICK_CHAT|ASK)=)[^\s]+").unwrap());

/// A name whose value is a secret (`X_TOKEN`), as `mask_secrets` reads names.
pub fn is_secret_name(name: &str) -> bool {
    SECRET.is_match(name)
}

/// Letters and digits mixed as no word, name, date or version has them: a piece of 8 or more with at least two digits,
/// going back and forth between the two, or of 16 or more.
pub fn looks_like_a_key(v: &str) -> bool {
    v.split(|c: char| !c.is_ascii_alphanumeric()).any(|p| {
        let digit = |b: &u8| b.is_ascii_digit();
        let digits = p.bytes().filter(|b| digit(b)).count();
        let turns = p.as_bytes().windows(2).filter(|w| digit(&w[0]) != digit(&w[1])).count();
        p.len() >= 8 && digits >= 2 && digits < p.len() && (turns >= 3 || p.len() >= 16)
    })
}

/// The board's and the AIs' own ids, times and the names of versions: hidden everywhere as a "key", they would take the
/// owner's page apart.
static OWN_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40}|(?:t|s|p|c|h|tu|toolu|srvtoolu|msg|req|run|call|resp|box)_.*|[0-9]{4}-?[0-9]{2}-?[0-9]{2}(?:[T_ -].*)?)$").unwrap()
});
/// An address that holds a key: a password or a DSN's key before the `@`.
static KEY_IN_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^\s/:@]*:[^\s/@]+|[^\s/:@]{8,})@").unwrap());

/// Whether a value somebody else gives as a key can be one. A saved key is hidden wherever it stands, so an ordinary
/// word, a field name, an id or a date must never become one. It refuses too much rather than too little: the user's own
/// Save takes anything.
pub fn may_be_a_key(v: &str) -> bool {
    let v = v.trim();
    if v.len() < 12 || OWN_ID.is_match(v) {
        return false;
    }
    // A service account's file on one line.
    if v.starts_with('{') {
        return v.contains("PRIVATE KEY") && serde_json::from_str::<serde::de::IgnoredAny>(v).is_ok();
    }
    if v.contains(char::is_whitespace) || v.starts_with(['/', '.', '~', '$', '#', '@']) {
        return false;
    }
    if v.contains("://") {
        return KEY_IN_URL.is_match(v) || HOOKS.is_match(v);
    }
    // Base64 cut into short pieces by its "/" and "+" (an AWS secret).
    let has = |f: fn(&u8) -> bool| v.bytes().filter(|b| f(b)).count();
    let base64 = v.len() >= 32 && v.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)) && has(u8::is_ascii_uppercase) >= 3 && has(u8::is_ascii_lowercase) >= 3 && has(u8::is_ascii_digit) >= 3;
    base64 || SHAPES.is_match(v) || MORE_SHAPES.is_match(v) || looks_like_a_key(v)
}

/// Whether a name with a value behind it means a key: some names say so by themselves, "token" is also a word of design
/// and of text, so its value has to look like one.
fn named_value(name: &str, v: &str) -> bool {
    let n: String = name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase();
    if v.starts_with("//") || v.starts_with("***") {
        return false;
    }
    if ["apikey", "accesskey", "secretkey", "privatekey", "authkey", "signingkey", "encryptionkey", "authtoken", "accesstoken", "refreshtoken", "bearertoken", "sessiontoken", "secret", "password", "passwd", "passphrase"].iter().any(|e| n.ends_with(e)) {
        return js_len(v) >= 6 && (v.bytes().any(|b| b.is_ascii_digit()) || (js_len(v) >= 20 && v.bytes().all(|b| b.is_ascii_alphanumeric())));
    }
    // A plain "key" is a word of code and lists: `key: t_20261225_ab12`.
    !n.ends_with("key") && looks_like_a_key(v)
}

/// A part of a saved secret this long, at a cut, is hidden too.
const PART_MIN: usize = 4;

/// Ends a value before a closing code mark, for the rules that go on to the next space; taken out again at the end.
const APART: char = '\u{2028}';

/// Hides keys in everything a colleague gets: saved keys, `mask_text`'s patterns, keys known by their shape and private
/// key blocks, also a part of one where a text was cut. It hides too much rather than too little.
pub struct ShareMask {
    secrets: std::sync::Arc<Vec<String>>,
    growing: bool,
}

impl ShareMask {
    pub fn new(secrets: std::sync::Arc<Vec<String>>) -> ShareMask {
        ShareMask { secrets, growing: false }
    }

    /// For a text that is still being typed: what may turn out to be a key at its end is hidden from its first
    /// character. Once whole, the same words show when they aren't one.
    pub fn growing(mut self) -> ShareMask {
        self.growing = true;
        self
    }

    /// One whole text.
    pub fn text(&self, text: &str) -> String {
        if text.len() < PART_MIN {
            return text.to_string();
        }
        let out = self.hide(text);
        let marks = |t: &str| t.bytes().filter(|b| *b == b'`').count();
        // A mark went with a key: once more with the marks set apart.
        if marks(&out) < marks(text) && !text.contains(APART) {
            return self.hide(&self.set_marks_apart(text)).replace(&format!("{APART}`"), "`");
        }
        out
    }

    /// Hides the keys inside `code marks` on one line that end with one, and puts `APART` before the closing mark, as a
    /// value goes on to the next space. Left alone where the mark may belong to the value: more than closing signs
    /// follow it before the next space, or a quote is still open.
    fn set_marks_apart(&self, text: &str) -> String {
        // Whole saved keys first: one may hold a mark.
        let text = self.secrets.iter().fold(text.to_string(), |t, s| t.replace(s.as_str(), "***"));
        let whole = ShareMask::new(self.secrets.clone());
        let mut out = String::with_capacity(text.len() + 16);
        for line in text.split_inclusive('\n') {
            // Where a single mark opened (just behind it), and up to where the line is copied.
            let (mut open, mut copied): (Option<usize>, usize) = (None, 0);
            for (i, _) in line.match_indices('`') {
                let b = line.as_bytes();
                if (i > 0 && b[i - 1] == b'`') || b.get(i + 1) == Some(&b'`') {
                    continue;
                }
                let Some(from) = open.take() else {
                    open = Some(i + 1);
                    continue;
                };
                let inside = &line[from..i];
                let closes = line[i + 1..].chars().take_while(|c| !c.is_whitespace()).all(|c| c.is_ascii_punctuation() || c == '…');
                if !closes || inside.matches('"').count() % 2 == 1 || inside.matches('\'').count() % 2 == 1 {
                    continue;
                }
                let hidden = whole.hide(inside);
                if hidden.ends_with("***") {
                    out.push_str(&line[copied..from]);
                    out.push_str(&hidden);
                    out.push(APART);
                    copied = i;
                }
            }
            out.push_str(&line[copied..]);
        }
        out
    }

    fn hide(&self, text: &str) -> String {
        let out = hide_blocks(text);
        let out = PEM_LINE.replace_all(&out, |c: &Captures| {
            let b = &c[2];
            // A checksum is plain hex; a key's body mixes the cases.
            if b.bytes().any(|x| x.is_ascii_uppercase()) && b.bytes().any(|x| x.is_ascii_lowercase()) { format!("{}***{}", &c[1], &c[3]) } else { c[0].to_string() }
        });
        let out = URL_PASS.replace_all(&out, "$1***@");
        let out = QUOTED.replace_all(&out, |c: &Captures| if c[2].bytes().any(|b| b.is_ascii_digit()) { format!("{}***", &c[1]) } else { c[0].to_string() });
        // Both before `mask_text`, which stops at the first space of a quoted value and takes a type for the value.
        let out = ENV_PAIR.replace_all(&out, "$1***");
        let out = HOOKS.replace_all(&out, "$1***");
        let out = NETRC.replace_all(&out, "$1***");
        let out = NETRC_LINE.replace_all(&out, "$1***");
        let out = BOARD_PASS.replace_all(&out, "$1***");
        let out = mask_text(&out, &self.secrets);
        let out = SHAPES.replace_all(&out, "$1***");
        let out = MORE_SHAPES.replace_all(&out, "$1***");
        let out = self.hide_values(&out);
        let out = SHAPE_CUT.replace_all(&out, "$1***$2");
        let out = MORE_CUT.replace_all(&out, |c: &Captures| if self.growing || !c[3].is_empty() || c[2].len() >= 4 { format!("{}***{}", &c[1], &c[3]) } else { c[0].to_string() });
        let out = GROWING_CUT.replace_all(&out, |c: &Captures| if self.growing || !c[2].is_empty() { format!("{}***{}", &c[1], &c[2]) } else { c[0].to_string() });
        self.hide_parts(&out)
    }

    /// `token: x` and the like, also a value that was cut or still grows.
    fn hide_values(&self, text: &str) -> String {
        VALUE
            .replace_all(text, |c: &Captures| {
                let cut = !c[5].is_empty() || c[4].ends_with("...") || (self.growing && c.get(0).is_some_and(|m| m.end() == text.len()));
                if cut || named_value(&c[2], &c[4]) { format!("{}{}{}***{}", &c[1], &c[2], &c[3], &c[5]) } else { c[0].to_string() }
            })
            .into_owned()
    }

    /// The start of a saved secret at the end of the text or before a `…`.
    fn hide_parts(&self, text: &str) -> String {
        let mut cuts: Vec<usize> = text.match_indices('…').map(|(i, _)| i).take(200).collect();
        cuts.push(text.trim_end().trim_end_matches("...").len());
        let mut out = text.to_string();
        for cut in cuts.into_iter().rev() {
            let head = &text[..cut];
            let part = self
                .secrets
                .iter()
                .filter_map(|s| s.char_indices().map(|(i, _)| i).filter(|i| *i >= PART_MIN && *i < s.len()).filter(|i| head.ends_with(&s[..*i])).max())
                .max();
            if let Some(n) = part {
                out.replace_range(cut - n..cut, "***");
            }
        }
        out
    }

    /// Every text of a JSON value, one by one. Lines of one file (a change's lines, a list of lines) are read as one
    /// text for private key blocks.
    pub fn value(&self, v: &mut Value) {
        match v {
            Value::String(s) => *s = self.text(s),
            Value::Array(a) => {
                if a.len() > 1 && a.iter_mut().all(|x| line_of(x).is_some()) {
                    hide_lines(a);
                }
                a.iter_mut().for_each(|x| self.value(x));
            }
            Value::Object(m) => {
                let odd: Vec<String> = m.keys().filter(|k| k.len() >= 16 && self.text(k) != **k).cloned().collect();
                for k in odd {
                    if let Some(x) = m.remove(&k) {
                        m.insert(self.text(&k), x);
                    }
                }
                for (k, x) in m.iter_mut() {
                    match x {
                        Value::String(s) if !s.is_empty() && SECRET_FIELD.is_match(k) => *s = "***".into(),
                        x => self.value(x),
                    }
                }
            }
            _ => {}
        }
    }
}

fn hide_blocks(text: &str) -> String {
    if !text.contains("PRIVATE KEY") {
        return text.to_string();
    }
    let mut out = PEM.replace_all(text, "***").into_owned();
    // The end of a block whose start was cut off.
    if let Some(m) = PEM_END.find_iter(&out).last() {
        out.replace_range(..m.end(), "***");
    }
    out
}

/// The text of a list's element when the element is a line: a text, or a change's `{type, text}`.
fn line_of(v: &mut Value) -> Option<&mut String> {
    match v {
        Value::String(s) => Some(s),
        Value::Object(m) if matches!(m.get("type").and_then(Value::as_str), Some("ctx" | "add" | "del")) => match m.get_mut("text") {
            Some(Value::String(s)) => Some(s),
            _ => None,
        },
        _ => None,
    }
}

fn hide_lines(lines: &mut [Value]) {
    let text = |v: &mut Value| line_of(v).map(|s| (PEM_BEGIN.is_match(s), PEM_END.is_match(s))).unwrap_or_default();
    let marks: Vec<(bool, bool)> = lines.iter_mut().map(text).collect();
    if !marks.iter().any(|m| m.0 || m.1) {
        return;
    }
    // Lines before a first end without a start belong to a block too.
    let mut inside = marks.iter().find(|m| m.0 != m.1).is_some_and(|m| m.1);
    for (v, (begin, end)) in lines.iter_mut().zip(marks) {
        if inside || begin || end {
            if let Some(s) = line_of(v) {
                *s = "***".into();
            }
        }
        inside = if begin && !end { true } else if end { false } else { inside };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn addresses_hide_their_keys() {
        assert_eq!(mask_url("https://x.example/mcp?api_key=abc123&team=1"), "https://x.example/mcp?api_key=***&team=1");
        assert_eq!(mask_url("https://x.example/mcp?token=abc"), "https://x.example/mcp?token=***");
        assert_eq!(mask_url("https://me:hunter2pass@x.example/mcp"), "https://me:***@x.example/mcp");
        assert_eq!(mask_url("https://mcp.notion.com/mcp"), "https://mcp.notion.com/mcp");
    }

    #[test]
    fn saved_secrets_are_unique_long_enough_and_longest_first() {
        let passes = vec![
            json!({ "secret": "short7x" }),
            json!({ "secret": "abcdefgh", "tokens": { "access": "0123456789abc", "refresh": "abcdefgh" } }),
            json!({ "oauth": { "clientSecret": "client-secret-1" } }),
        ];
        assert_eq!(saved_secrets(&passes), vec!["client-secret-1", "0123456789abc", "abcdefgh"]);
        assert_eq!(pass_secrets(&passes), vec!["short7x", "abcdefgh", "0123456789abc", "abcdefgh", "client-secret-1"]);
    }

    #[test]
    fn mask_saved_json_replaces_the_escaped_form() {
        let secrets = vec!["sk\"quote\\x".to_string()];
        let text = serde_json::to_string(&json!({ "a": "has sk\"quote\\x in it" })).unwrap();
        assert_eq!(mask_saved_json(&secrets, &text), r#"{"a":"has *** in it"}"#);
    }

    #[test]
    fn mask_saved_json_leaves_field_names() {
        let s = vec!["keyCards".to_string(), "12345678".to_string()];
        assert_eq!(mask_saved_json(&s, r#"{"keyCards" : {"a":"my keyCards","b":["keyCards","x\\"],"c":"\"keyCards\":"},"keyCardsOld":1}"#), r#"{"keyCards" : {"a":"my ***","b":["***","x\\"],"c":"\"***\":"},"keyCardsOld":1}"#);
        // Not JSON (a prompt, a cut line): hidden everywhere.
        assert_eq!(mask_saved_json(&s, r#"see "keyCards": keyCards"#), r#"see "***": ***"#);
        assert_eq!(mask_saved_json(&s, r#"{"a":"12345678 ä"}"#), r#"{"a":"*** ä"}"#);
        assert_eq!(mask_saved_json(&s, r#""keyCards""#), r#""***""#);
    }

    #[test]
    fn a_colleagues_key_is_no_word_id_or_date() {
        for v in [
            "keyCards", "profiles", "assistant", "openQuestions", "in_progress_and_more", "correct-horse-battery-staple", "2026-12-25", "2026-12-25T20:03:09.601Z", "20261225T200309Z", "t_20261225_l7xe", "ck/t_20261225_pwzo-server-check",
            "s_NiyEgtZHMqgp1x2y", "toolu_01AbCdEf2345GhJk", "ff0e3610-335e-4eb7-ab15-e179b4454438", "3b2fb1a50c1d2e3f405162738495a6b7c8d9e0f1", "claude-opus-4-5-20251101", "https://leo.example.dev/t/a1b2c3d4e5f6a7b8", "/api/attachments/0123456789abcdef0123456789abcdef.png",
            "the key a1b2c3d4e5f6a7b8", "a1b2c3d4", "123456789012345678", "", "{\"a\":\"a1b2c3d4e5f6a7b8\"}", "postgres://localhost/shop1", "src/components/MenuSheet/Index2/Panel",
        ] {
            assert!(!may_be_a_key(v), "{v}");
        }
        for v in [
            "sk-proj-abcdefghijklmnopqrst", "ghp_abcdefghijklmnopqrst0123", "0123456789abcdef0123456789abcdef", "a1b2c3d4-e5f6g7h8", "Tr0ub4dor&3xyz", concat!("AKIA", "IOSFODNN7EXAMPLE"), concat!("wJ4lrXUt/FEMI+K7MDE/", "bPxRfi/YEXA1PLE/EYxq"),
            "postgres://app:hunter2x@db.example.com/shop", "https://0a1b2c3d4e5f@o1.ingest.example.io/42", "https://hooks.slack.com/services/T0/B0/abc", "123456789012-a1b2c3d4e5f6g7h8.apps.googleusercontent.com", concat!("AC0123456789abcdef", "0123456789abcdef"),
            "{\"type\":\"service_account\",\"private_key\":\"-----BEGIN PRIVATE KEY-----\\nabc\"}",
        ] {
            assert!(may_be_a_key(v), "{v}");
        }
    }

    // Expected values from Bun: maskText(input, ["s3cr3t-value"]).
    #[test]
    fn mask_text_matches_bun() {
        let s = vec!["s3cr3t-value".to_string()];
        let cases = [
            ("failed with s3cr3t-value here", "failed with *** here"),
            ("Authorization: Bearer abcdefghijklmnop rest", "Authorization: Bearer *** rest"),
            ("TOKEN abcdefghijklmnopq", "TOKEN ***"),
            ("token short", "token short"),
            (r#"{"access_token":"xyz123","other":1}"#, r#"{"access_token":"***","other":1}"#),
            ("password = hunter2, ok", "password = ***, ok"),
            ("https://x.io/a?api_key=abc&q=1", "https://x.io/a?api_key=***"),
            ("https://x.io/a?auth=abc&q=1", "https://x.io/a?auth=***&q=1"),
            ("x --pass\u{85}v", "x --pass\u{85}v"),
            ("run --token abc --name x", "run --token *** --name x"),
            ("run --token -x --auth=-y --sig=z", "run --token -x --auth=-y --sig=***"),
            ("MY_SECRET=abc PLAIN=def", "MY_SECRET=*** PLAIN=def"),
            ("", ""),
        ];
        for (input, want) in cases {
            assert_eq!(mask_text(input, &s), want, "{input}");
        }
    }

    fn share() -> ShareMask {
        ShareMask::new(std::sync::Arc::new(vec!["hunter2-saved-value".to_string()]))
    }

    #[test]
    fn a_colleague_never_sees_a_key() {
        let m = share();
        for (text, hidden) in [
            ("the key is hunter2-saved-value ok", "hunter2"),
            ("PAYMENT_KEY=abc123", "abc123"),
            ("run (PAYMENT_KEY=abc123)", "abc123"),
            ("env \"PAYMENT_KEY=abc123\"", "abc123"),
            ("PAYMENT_KEY='abc 123' go", "123"),
            ("PAYMENT_KEY_LIVE=abc123;x", "abc123"),
            ("Authorization: Bearer abcdefghijklmnop", "abcdefgh"),
            ("const apiKey: string = 'zz91kd81kd01'", "zz91"),
            ("{\"authToken\": \"zz91kd81kd01\"}", "zz91"),
            ("postgres://me:pa55word@db.example/x", "pa55"),
            (concat!("(sk-", "abcdefghijklmnop0123)"), "abcdef"),
            ("ghp_abcdefghijklmnopqrstuvwxyz0123456789", "abcdef"),
            ("github_pat_11ABCDEFG0123456789_abcdefg", "ABCDEFG"),
            ("xoxb-123456789012-abcdef", "123456"),
            (concat!("AKIA", "ABCDEFGHIJKLMNOP"), "ABCDEF"),
            ("AIzaSyA0123456789abcdefghijklmnopqrstuv", "SyA012"),
            ("ckb_abcdefghijklmnopqrstuvwxyz", "abcdef"),
            ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl end", "eyJ"),
            ("a\n-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\nxyz\n-----END RSA PRIVATE KEY-----\nb", "MIIE"),
            ("a -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNz still coming", "b3Bl"),
            ("b3BlbnNz\n-----END OPENSSH PRIVATE KEY-----\nafter", "b3Bl"),
            ("+AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdEfGhIjKlMnOpQrStUvWxYz", "AbCdEf"),
            ("a cut one: hunter2-sav", "hunter"),
            ("a cut one: hunter2-sav… (12 more characters, not sent live)", "hunter"),
            ("a cut one: sk-ant-ap… more", "ant-ap"),
            ("a cut one: ghp_ab", "ghp_"),
        ] {
            let out = m.text(text);
            assert!(!out.contains(hidden) && out.contains("***"), "{text} -> {out}");
        }
        for text in ["a task-force and risk-free plan", "monkey business", "5b4a1c0b2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccdde", "keyboard: \"left arrow\"", "/api/attachments/0123456789abcdef0123456789abcdef.png", "The author: Leo", "", "ok"] {
            assert_eq!(m.text(text), text);
        }
    }

    /// The kinds of keys the security check found in full, made up.
    const X: &str = "aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY";

    #[test]
    fn more_kinds_of_keys_are_hidden_and_never_shown_while_typed() {
        let hex = "a1".repeat(20);
        for (before, key) in [
            ("https://hooks.slack.com/services/", format!("T0AAAAAAA/B0AAAAAAA/{X}")), ("https://discord.com/api/webhooks/", format!("123456789012/{X}")),
            ("", format!("1234567890:AA{X}x")), ("https://api.telegram.org/", format!("bot1234567890:AA{X}x/sendMessage")),
            ("", format!("lin_api_{X}")), ("", format!("ntn_{X}")), ("", format!("secret_{X}{X}")), ("", format!("sbp_{hex}")), ("", format!("sb_secret_{X}")), ("", format!("vcp_{X}")),
            ("", format!("dckr_pat_{X}")), ("", format!("cfut_{X}")), ("", format!("eyJhIjoi{X}")), ("", format!("gsk_{X}")), ("", format!("re_{}_{X}", &X[..8])), ("", format!("key-{}", &hex[..32])),
            ("token: ", X.into()), ("aws_secret_access_key: ", X.into()), ("api-key: ", X.into()), ("db_password: ", X.into()), ("X-Api-Key: ", X.into()), ("//registry.npmjs.org/:_authToken=", X.into()),
            ("//registry.npmjs.org/:_auth=", X.into()), ("machine x.dev login me password ", X.into()), ("machine x.dev\n  login me\n  password ", X.into()), ("authToken = ", X.into()), ("client-secret: ", X.into()),
            ("CKANBAN_HUDDLE_AGENT=h_1/mia/", X.into()),
        ] {
            let whole = format!("here {before}{key} end");
            let out = share().text(&whole);
            assert!(out.contains("***") && !out.contains(&X[..4]) && !out.contains("a1a1") && out.ends_with(" end") && out.starts_with("here "), "{whole} -> {out}");
            // Cut anywhere with a mark behind it, and typed letter by letter.
            for n in 5 + before.len() + 1..=5 + before.len() + key.len() {
                let part = &whole[..n];
                let (typed, cut) = (share().growing().text(part), share().text(&format!("{part}…")));
                assert!(!typed.contains(&X[..2]) && !typed.contains("a1a") && !cut.contains(&X[..4]) && !cut.contains("a1a1"), "{part} -> {typed} | {cut}");
            }
        }
    }

    #[test]
    fn ordinary_words_about_tokens_stay() {
        for text in [
            "token: color-primary-500", "The design token: --sp-4h", "token: surface", "Use the token: primary", "key: t_20261225_ab12", "tokens: 123456789", "The auth: email only", "token: 2026-12-26",
            "secret_name is a field", "vca_ and re_use", "the key: left arrow", "a machine that has a password field", "password field", "at 20261225: it rained", "https://hooks.slack.com/ is the host", "monkey: banana2go", "token: t_20261225_s1cy",
        ] {
            assert_eq!(share().text(text), text);
        }
        // While it is typed the end may be hidden; the whole reply shows it.
        assert_eq!(share().growing().text("Use the token: prim"), "Use the token: ***");
        assert_eq!(share().growing().text("Use the token: primary for text"), "Use the token: primary for text");
    }

    /// Seen on the first shared ticket: the closing mark went with the key, and the words behind it showed as code.
    #[test]
    fn a_key_in_code_marks_leaves_the_marks() {
        for (text, want) in [
            ("one line `TRIAL_API_KEY=made-up-value-1234567890` (it tests `***`).", "one line `TRIAL_API_KEY=***` (it tests `***`)."),
            ("`PAYMENT_KEY=abc123`, then `PAYMENT_KEY=abc124`.", "`PAYMENT_KEY=***`, then `PAYMENT_KEY=***`."),
            ("run `tool --token abc123` now", "run `tool --token ***` now"),
            ("**`PAYMENT_KEY=abc123`**", "**`PAYMENT_KEY=***`**"),
        ] {
            assert_eq!(share().text(text), want);
            assert_eq!(share().growing().text(text), want);
        }
        // A mark that may be part of the value, or stands in an open quote, goes with it, as before.
        for text in ["`PAYMENT_KEY=ab`cdef", "`PAYMENT_KEY=ab`cdef` x", "`PAYMENT_KEY=\"ab` cdef\" x", "PAYMENT_KEY=ab`cdef go"] {
            let out = share().text(text);
            assert!(!out.contains("ab") && !out.contains("cdef"), "{text} -> {out}");
        }
        let odd = ShareMask::new(std::sync::Arc::new(vec!["ab` cdef".to_string()]));
        for text in ["`PAYMENT_KEY=ab` cdef x `PAYMENT_KEY=abc123` y", "`PAYMENT_KEY=abc123` y `PAYMENT_KEY=ab` cdef"] {
            let out = odd.text(text);
            assert!(!out.contains("cdef") && !out.contains("abc1"), "{text} -> {out}");
        }
        for text in ["use `--token` first", "the `password` field and `KEY`", "`a` `b` c"] {
            assert_eq!(share().text(text), text);
        }
    }

    #[test]
    fn a_growing_draft_never_shows_part_of_a_block() {
        let m = share();
        let whole = "Here:\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\nkqhkiG9w0BAQ\n-----END PRIVATE KEY-----\nPAYMENT_KEY=abc123 and ghp_abcdefghijklmnopqrstuvwxyz0123 done";
        for n in 0..=whole.len() {
            let out = m.text(&whole[..n]);
            assert!(!["MIIE", "kqhk", "abc1", "ghp_"].iter().any(|k| out.contains(k)), "{n}: {out}");
        }
    }

    #[test]
    fn values_are_masked_text_by_text_and_a_change_line_by_line() {
        let m = share();
        let line = |t: &str, s: &str| json!({ "type": t, "text": s, "old": 1, "new": 2 });
        let mut v = json!({
            "input": { "api_key": "short", "note": "fine", "n": 5 },
            "lines": [line("ctx", "before"), line("add", "-----BEGIN PRIVATE KEY-----"), line("add", "MIIEshort"), line("add", "-----END PRIVATE KEY-----"), line("ctx", "after")],
            "tail": [line("ctx", "MIIEshort"), line("del", "-----END PRIVATE KEY-----"), line("ctx", "after")],
            "list": ["-----BEGIN PRIVATE KEY-----", "MIIEshort"],
            "escaped": "{\"password\":\"p\\\"q\"}",
        });
        m.value(&mut v);
        let out = v.to_string();
        assert!(!out.contains("MIIE") && !out.contains("short") && out.contains("before") && out.matches("after").count() == 2, "{out}");
        assert_eq!((v["input"]["note"].clone(), v["input"]["n"].clone()), (json!("fine"), json!(5)));
    }
}
