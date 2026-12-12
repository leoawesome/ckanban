//! The Ask passes alive now (`runloop/ask.rs` makes and drops them) and `ask_target`, which the chat routes
//! (`sessions/routes.rs`) and the daemon's gate check. Here, below the sessions crate, so both can reach it.

use std::sync::LazyLock;

use parking_lot::Mutex;

/// The passes of the Ask runs alive now (`<board>/<target>/<secret>`); at most a few, so a list.
pub(crate) static PASSES: LazyLock<Mutex<Vec<String>>> = LazyLock::new(|| Mutex::new(Vec::new()));

/// A new pass for an Ask run on `slug`'s ticket `target`, valid until `drop_pass`.
pub fn new_pass(slug: &str, target: &str) -> String {
    let mut b = [0u8; 24];
    let _ = getrandom::fill(&mut b);
    use base64::Engine;
    let pass = format!("{slug}/{target}/{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b));
    PASSES.lock().push(pass.clone());
    pass
}

pub fn drop_pass(pass: &str) {
    PASSES.lock().retain(|p| p != pass);
}

/// The board and ticket a pass may read, when it belongs to an Ask run alive now (compared in constant time).
pub fn ask_target(pass: &str) -> Option<(String, String)> {
    let mut it = pass.splitn(3, '/');
    let (slug, target, secret) = (it.next()?, it.next()?, it.next()?);
    if slug.is_empty() || target.is_empty() || secret.is_empty() {
        return None;
    }
    let live = PASSES.lock().iter().fold(false, |hit, p| hit | crate::gate::edge::secret_matches(pass.as_bytes(), p));
    live.then(|| (slug.to_string(), target.to_string()))
}
