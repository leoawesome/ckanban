//! The Cloudflare Access login check of the gate port: the token Cloudflare puts on every request it lets through
//! (`Cf-Access-Jwt-Assertion`, else the `CF_Authorization` cookie) must be a JWT signed with RS256 by one of the
//! team's keys (`https://<team>/cdn-cgi/access/certs`), issued by `https://<team>`, for the board's app (`aud`), in
//! date (60 s leeway) and for an allowed email. Anything else is refused; `Cf-Access-Authenticated-User-Email` is
//! never read.
//!
//! The JWT is checked by hand (a few lines) with `aws-lc-rs`, already in the build for push notifications, so no new
//! crate: only RS256 exists here, so `none`, HS256 and every other `alg` are refused before any key is looked at.
//!
//! Keys: fetched once and kept for `REFRESH_EVERY`; fetched again after that, or when a token names a key id the
//! cache doesn't have (Cloudflare rotating its keys), but never more than once per `MIN_FETCH_GAP` whatever the
//! requests carry, and one fetch at a time. When a fetch fails, keys fetched less than `KEYS_MAX_AGE` ago still
//! count; with none, every request is refused. No lock is held across a fetch.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::FutureExt;
use futures_util::future::{BoxFuture, Shared};
use hyper::header::HeaderMap;
use parking_lot::Mutex;
use serde_json::Value;

use super::settings::CfSettings;

/// Clock leeway for `exp`, `nbf` and `iat`, in seconds.
pub const LEEWAY: i64 = 60;
/// Keys are fetched again after this.
pub const REFRESH_EVERY: Duration = Duration::from_secs(60 * 60);
/// Keys older than this are dropped when a fetch fails.
pub const KEYS_MAX_AGE: Duration = Duration::from_secs(3 * 60 * 60);
/// The least time between two fetches of the keys, whatever the requests carry.
pub const MIN_FETCH_GAP: Duration = Duration::from_secs(30);
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
/// Tests only: the address the team's keys are fetched from (`http://127.0.0.1:<port>/certs`), in place of
/// `https://<team>/cdn-cgi/access/certs`. The issuer check still uses the team.
pub const CERTS_URL_ENV: &str = "CKANBAN_CF_CERTS_URL";
pub const TOKEN_HEADER: &str = "cf-access-jwt-assertion";
pub const TOKEN_COOKIE: &str = "CF_Authorization";
/// Longer tokens are refused unread.
const MAX_TOKEN: usize = 16 * 1024;

/// Why a request was refused (for the log; never holds the token or anything from it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    NoToken,
    Malformed,
    BadAlg,
    UnknownKey,
    BadSignature,
    KeysUnavailable,
    WrongIssuer,
    WrongAudience,
    Expired,
    NotYetValid,
    NoEmail,
    EmailNotAllowed,
}

impl Refusal {
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::NoToken => "no Cloudflare login token",
            Refusal::Malformed => "the login token isn't a well-formed JWT",
            Refusal::BadAlg => "the login token isn't signed with RS256",
            Refusal::UnknownKey => "the login token names a key the Cloudflare team doesn't have",
            Refusal::BadSignature => "the login token's signature doesn't match the team's key",
            Refusal::KeysUnavailable => "the Cloudflare team's keys couldn't be fetched",
            Refusal::WrongIssuer => "the login token is from another Cloudflare team",
            Refusal::WrongAudience => "the login token is for another Cloudflare app",
            Refusal::Expired => "the login token has expired",
            Refusal::NotYetValid => "the login token isn't valid yet",
            Refusal::NoEmail => "the login token has no email",
            Refusal::EmailNotAllowed => "the login's email isn't on the allowed list",
        }
    }
}

/// The login token of a request: the one `Cf-Access-Jwt-Assertion` header, else the `CF_Authorization` cookie. Two
/// assertion headers, or two different cookies, are refused (None).
pub fn token_of(headers: &HeaderMap) -> Option<String> {
    let mut asserted = headers.get_all(TOKEN_HEADER).iter();
    if let Some(v) = asserted.next() {
        if asserted.next().is_some() {
            return None;
        }
        return v.to_str().ok().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    }
    let mut found: Option<String> = None;
    for line in headers.get_all(hyper::header::COOKIE) {
        let Ok(line) = line.to_str() else { continue };
        for pair in line.split(';') {
            let Some((k, v)) = pair.split_once('=') else { continue };
            if k.trim() != TOKEN_COOKIE {
                continue;
            }
            let v = v.trim().to_string();
            match &found {
                Some(f) if *f != v => return None,
                _ => found = Some(v),
            }
        }
    }
    found.filter(|t| !t.is_empty())
}

/// Fetches a URL's body text (the real one uses reqwest; tests count calls and answer what they like).
pub type Fetch = Arc<dyn Fn(String) -> BoxFuture<'static, Result<String, String>> + Send + Sync>;

pub fn http_fetch() -> Fetch {
    Arc::new(|url: String| {
        async move {
            let client = reqwest::Client::builder()
                .timeout(FETCH_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| e.to_string())?;
            let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                return Err(format!("HTTP {}", res.status().as_u16()));
            }
            let bytes = res.bytes().await.map_err(|e| e.to_string())?;
            if bytes.len() > 256 * 1024 {
                return Err("the answer is too big".into());
            }
            String::from_utf8(bytes.to_vec()).map_err(|_| "the answer isn't text".to_string())
        }
        .boxed()
    })
}

/// Key id to (modulus, exponent), big-endian bytes.
type Keys = HashMap<String, (Vec<u8>, Vec<u8>)>;

/// The team's keys.
struct KeySet {
    url: String,
    keys: Keys,
    at: Instant,
}

type Fetching = Shared<BoxFuture<'static, Option<Arc<KeySet>>>>;

pub struct Verifier {
    fetch: Fetch,
    url_override: Option<String>,
    keys: Mutex<Option<Arc<KeySet>>>,
    /// The last fetch started (its URL and when), for `MIN_FETCH_GAP`.
    last_try: Mutex<Option<(String, Instant)>>,
    fetching: Mutex<Option<(String, Fetching)>>,
}

impl Verifier {
    /// The daemon's: keys over HTTPS (or `CKANBAN_CF_CERTS_URL` in tests).
    pub fn new() -> Arc<Verifier> {
        // Only a server on this Mac's loopback (a test's fake): never another address.
        let url_override = std::env::var(CERTS_URL_ENV).ok().filter(|u| loopback_url(u));
        Self::with(http_fetch(), url_override)
    }

    pub fn with(fetch: Fetch, url_override: Option<String>) -> Arc<Verifier> {
        Arc::new(Verifier { fetch, url_override, keys: Mutex::new(None), last_try: Mutex::new(None), fetching: Mutex::new(None) })
    }

    pub fn certs_url(&self, s: &CfSettings) -> String {
        self.url_override.clone().unwrap_or_else(|| format!("https://{}/cdn-cgi/access/certs", s.team_domain))
    }

    /// Checks a token against settings that are `ready()`; Ok: the login's email.
    #[cfg_attr(not(test), allow(dead_code))] // The gate uses `verify_until`.
    pub async fn verify(&self, token: &str, s: &CfSettings, now_secs: i64) -> Result<String, Refusal> {
        self.verify_until(token, s, now_secs).await.map(|(email, _)| email)
    }

    /// `verify`, plus the token's `exp` (seconds): a long-lived connection it opens must end then.
    pub async fn verify_until(&self, token: &str, s: &CfSettings, now_secs: i64) -> Result<(String, i64), Refusal> {
        if token.len() > MAX_TOKEN {
            return Err(Refusal::Malformed);
        }
        let mut parts = token.split('.');
        let (Some(h64), Some(p64), Some(s64), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return Err(Refusal::Malformed);
        };
        let header = decode_json(h64)?;
        if header.get("alg").and_then(Value::as_str) != Some("RS256") {
            return Err(Refusal::BadAlg);
        }
        // Extensions this check doesn't know must be understood or the token refused (RFC 7515 4.1.11).
        if header.get("crit").is_some() {
            return Err(Refusal::Malformed);
        }
        let kid = header.get("kid").and_then(Value::as_str).filter(|k| !k.is_empty()).ok_or(Refusal::Malformed)?;
        let sig = URL_SAFE_NO_PAD.decode(s64).map_err(|_| Refusal::Malformed)?;
        let claims = decode_json(p64)?;
        let (n, e) = self.key(s, kid).await?;
        let key = aws_lc_rs::signature::RsaPublicKeyComponents { n: n.as_slice(), e: e.as_slice() };
        let signed = &token[..h64.len() + 1 + p64.len()];
        key.verify(&aws_lc_rs::signature::RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &sig).map_err(|_| Refusal::BadSignature)?;
        let email = check_claims(&claims, s, now_secs)?;
        let exp = claims.get("exp").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        Ok((email, exp))
    }

    /// The key `kid` of the team, fetching the keys when needed (and allowed).
    async fn key(&self, s: &CfSettings, kid: &str) -> Result<(Vec<u8>, Vec<u8>), Refusal> {
        let url = self.certs_url(s);
        let cached = self.keys.lock().clone().filter(|k| k.url == url);
        if let Some(k) = &cached
            && k.at.elapsed() < REFRESH_EVERY
            && let Some(key) = k.keys.get(kid)
        {
            return Ok(key.clone());
        }
        // Stale, or a key id it doesn't know: fetch again (at most once per MIN_FETCH_GAP).
        let fresh = self.refresh(&url).await;
        let set = match fresh {
            Some(f) => f,
            None => self.keys.lock().clone().filter(|k| k.url == url && k.at.elapsed() < KEYS_MAX_AGE).ok_or(Refusal::KeysUnavailable)?,
        };
        set.keys.get(kid).cloned().ok_or(Refusal::UnknownKey)
    }

    /// Fetches the keys unless a fetch of this URL started less than `MIN_FETCH_GAP` ago; joins a fetch under way.
    /// None: no new keys (not allowed yet, or the fetch failed).
    async fn refresh(&self, url: &str) -> Option<Arc<KeySet>> {
        let fut = {
            let mut fetching = self.fetching.lock();
            match &*fetching {
                Some((u, f)) if u == url => f.clone(),
                _ => {
                    let mut last = self.last_try.lock();
                    if last.as_ref().is_some_and(|(u, t)| u == url && t.elapsed() < MIN_FETCH_GAP) {
                        return None;
                    }
                    *last = Some((url.to_string(), Instant::now()));
                    let (fetch, u) = (self.fetch.clone(), url.to_string());
                    let f: Fetching = async move {
                        match fetch(u.clone()).await {
                            Ok(text) => match parse_keys(&text) {
                                Some(keys) => Some(Arc::new(KeySet { url: u, keys, at: Instant::now() })),
                                None => {
                                    eprintln!("ckanban-rs: Cloudflare gate: the team's keys answer has no usable RSA key");
                                    None
                                }
                            },
                            Err(e) => {
                                eprintln!("ckanban-rs: Cloudflare gate: can't fetch the team's keys: {e}");
                                None
                            }
                        }
                    }
                    .boxed()
                    .shared();
                    *fetching = Some((url.to_string(), f.clone()));
                    f
                }
            }
        };
        let got = fut.await;
        {
            let mut fetching = self.fetching.lock();
            if fetching.as_ref().is_some_and(|(u, _)| u == url) {
                *fetching = None;
            }
        }
        if let Some(k) = &got {
            *self.keys.lock() = Some(k.clone());
        }
        got
    }

    /// The timer's refresh: fetch the keys when they are due (no-op otherwise).
    pub async fn refresh_if_due(&self, s: &CfSettings) {
        let url = self.certs_url(s);
        let due = self.keys.lock().as_ref().is_none_or(|k| k.url != url || k.at.elapsed() >= REFRESH_EVERY);
        if due {
            self.refresh(&url).await;
        }
    }
}

/// `http://127.0.0.1:<port>/...` with no user part (`http://127.0.0.1:80@evil.com/` names evil.com).
pub(crate) fn loopback_url(u: &str) -> bool {
    url::Url::parse(u).is_ok_and(|p| {
        p.scheme() == "http" && p.host_str() == Some("127.0.0.1") && p.username().is_empty() && p.password().is_none()
    })
}

fn decode_json(part: &str) -> Result<Value, Refusal> {
    let bytes = URL_SAFE_NO_PAD.decode(part).map_err(|_| Refusal::Malformed)?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| Refusal::Malformed)?;
    if v.is_object() { Ok(v) } else { Err(Refusal::Malformed) }
}

/// The keys of a JWKS answer (`{"keys":[{kid, kty: "RSA", n, e, alg?, use?}]}`); None when it has no usable one.
fn parse_keys(text: &str) -> Option<Keys> {
    let v: Value = serde_json::from_str(text).ok()?;
    let mut out = HashMap::new();
    for k in v.get("keys")?.as_array()? {
        let s = |f: &str| k.get(f).and_then(Value::as_str);
        if s("kty") != Some("RSA") || s("alg").is_some_and(|a| a != "RS256") || s("use").is_some_and(|u| u != "sig") {
            continue;
        }
        let (Some(kid), Some(n), Some(e)) = (s("kid"), s("n"), s("e")) else { continue };
        let (Ok(n), Ok(e)) = (URL_SAFE_NO_PAD.decode(n.trim_end_matches('=')), URL_SAFE_NO_PAD.decode(e.trim_end_matches('='))) else { continue };
        if kid.is_empty() || n.is_empty() || e.is_empty() {
            continue;
        }
        out.insert(kid.to_string(), (n, e));
    }
    if out.is_empty() { None } else { Some(out) }
}

/// The claims after the signature passed: issuer, audience, dates and email.
fn check_claims(c: &Value, s: &CfSettings, now: i64) -> Result<String, Refusal> {
    if c.get("iss").and_then(Value::as_str) != Some(s.issuer().as_str()) {
        return Err(Refusal::WrongIssuer);
    }
    let aud_ok = match c.get("aud") {
        Some(Value::String(a)) => *a == s.aud,
        Some(Value::Array(list)) => list.iter().any(|a| a.as_str() == Some(s.aud.as_str())),
        _ => false,
    };
    if !aud_ok {
        return Err(Refusal::WrongAudience);
    }
    let time = |f: &str| -> Result<Option<f64>, Refusal> {
        match c.get(f) {
            None => Ok(None),
            Some(v) => v.as_f64().filter(|x| x.is_finite()).map(Some).ok_or(Refusal::Malformed),
        }
    };
    let now = now as f64;
    let leeway = LEEWAY as f64;
    let exp = time("exp")?.ok_or(Refusal::Malformed)?;
    if now > exp + leeway {
        return Err(Refusal::Expired);
    }
    if time("nbf")?.is_some_and(|nbf| now + leeway < nbf) || time("iat")?.is_some_and(|iat| iat > now + leeway) {
        return Err(Refusal::NotYetValid);
    }
    let email = c.get("email").and_then(Value::as_str).filter(|e| !e.is_empty()).ok_or(Refusal::NoEmail)?;
    if !s.allows(email) {
        return Err(Refusal::EmailNotAllowed);
    }
    Ok(email.to_string())
}

#[cfg(test)]
pub(crate) mod testkit {
    //! A locally generated RSA key that signs tokens like Cloudflare's, and its JWKS answer.
    use super::*;
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{KeyPair, RSA_PKCS1_SHA256, RsaKeyPair};
    use serde_json::json;

    pub struct TestKey {
        pub kid: String,
        pair: RsaKeyPair,
    }

    impl TestKey {
        pub fn new(kid: &str) -> TestKey {
            TestKey { kid: kid.into(), pair: RsaKeyPair::generate(aws_lc_rs::rsa::KeySize::Rsa2048).unwrap() }
        }

        /// (n, e) from the PKCS#1 RSAPublicKey DER: SEQUENCE { INTEGER n, INTEGER e }.
        pub fn n_e(&self) -> (Vec<u8>, Vec<u8>) {
            let der = self.pair.public_key().as_ref().to_vec();
            fn tlv(b: &[u8]) -> (&[u8], &[u8]) {
                let (len, hdr) = if b[1] < 0x80 {
                    (b[1] as usize, 2)
                } else {
                    let k = (b[1] & 0x7f) as usize;
                    (b[2..2 + k].iter().fold(0usize, |a, x| a * 256 + *x as usize), 2 + k)
                };
                (&b[hdr..hdr + len], &b[hdr + len..])
            }
            let (seq, _) = tlv(&der);
            let (n, rest) = tlv(seq);
            let (e, _) = tlv(rest);
            let strip = |x: &[u8]| x.iter().skip_while(|b| **b == 0).copied().collect::<Vec<u8>>();
            (strip(n), strip(e))
        }

        pub fn jwk(&self) -> Value {
            let (n, e) = self.n_e();
            json!({ "kid": self.kid, "kty": "RSA", "alg": "RS256", "use": "sig", "n": URL_SAFE_NO_PAD.encode(n), "e": URL_SAFE_NO_PAD.encode(e) })
        }

        pub fn sign_raw(&self, header: &Value, claims: &Value) -> String {
            let input = format!("{}.{}", URL_SAFE_NO_PAD.encode(header.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
            let mut sig = vec![0u8; self.pair.public_modulus_len()];
            self.pair.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), input.as_bytes(), &mut sig).unwrap();
            format!("{input}.{}", URL_SAFE_NO_PAD.encode(sig))
        }

        pub fn sign(&self, claims: &Value) -> String {
            self.sign_raw(&json!({ "alg": "RS256", "kid": self.kid, "typ": "JWT" }), claims)
        }
    }

    pub fn jwks(keys: &[&TestKey]) -> String {
        json!({ "keys": keys.iter().map(|k| k.jwk()).collect::<Vec<_>>(), "public_cert": {}, "public_certs": [] }).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::testkit::*;
    use super::*;
    use crate::outside::cloudflare::settings::STAGE_DONE;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const NOW: i64 = 1_800_000_000;

    fn settings() -> CfSettings {
        CfSettings {
            enabled: true,
            stage: STAGE_DONE.into(),
            team_domain: "spring-boat-13da.cloudflareaccess.com".into(),
            aud: "aud-tag".into(),
            allowed_emails: vec!["Leo@Example.com".into()],
            hostname: "leo.example.dev".into(),
            ..Default::default()
        }
    }

    fn claims() -> Value {
        json!({
            "iss": "https://spring-boat-13da.cloudflareaccess.com",
            "aud": ["aud-tag"],
            "email": "leo@example.com",
            "exp": NOW + 3600,
            "iat": NOW - 10,
            "nbf": NOW - 10,
            "type": "app",
            "sub": "u1",
        })
    }

    /// A fake certs endpoint: answers `body` (or fails), counts calls.
    fn fake(body: Arc<Mutex<Result<String, String>>>, calls: Arc<AtomicUsize>) -> Arc<Verifier> {
        let fetch: Fetch = Arc::new(move |url: String| {
            assert_eq!(url, "https://spring-boat-13da.cloudflareaccess.com/cdn-cgi/access/certs");
            calls.fetch_add(1, Ordering::SeqCst);
            let b = body.lock().clone();
            async move { b }.boxed()
        });
        Verifier::with(fetch, None)
    }

    type Answer = Arc<Mutex<Result<String, String>>>;

    fn setup(keys: &[&TestKey]) -> (Arc<Verifier>, Arc<AtomicUsize>, Answer) {
        let body = Arc::new(Mutex::new(Ok(jwks(keys))));
        let calls = Arc::new(AtomicUsize::new(0));
        (fake(body.clone(), calls.clone()), calls, body)
    }

    fn with(f: impl FnOnce(&mut Value)) -> Value {
        let mut c = claims();
        f(&mut c);
        c
    }

    #[tokio::test]
    async fn valid_token_passes_and_keys_are_cached() {
        let k = TestKey::new("k1");
        let (v, calls, _) = setup(&[&k]);
        assert_eq!(v.verify(&k.sign(&claims()), &settings(), NOW).await, Ok("leo@example.com".into()));
        // A string audience and an upper-case email pass too.
        let t = k.sign(&with(|c| {
            c["aud"] = json!("aud-tag");
            c["email"] = json!("LEO@example.COM");
        }));
        assert!(v.verify(&t, &settings(), NOW).await.is_ok());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn bad_tokens_are_refused() {
        let k = TestKey::new("k1");
        let other = TestKey::new("k1");
        let (v, _, _) = setup(&[&k]);
        let s = settings();
        let cases: Vec<(String, Refusal)> = vec![
            (String::new(), Refusal::Malformed),
            ("a.b".into(), Refusal::Malformed),
            ("a.b.c.d".into(), Refusal::Malformed),
            // Forged: signed by another key with the same key id.
            (other.sign(&claims()), Refusal::BadSignature),
            // The claims changed after signing.
            ({
                let t = k.sign(&claims());
                let p: Vec<&str> = t.split('.').collect();
                let changed = URL_SAFE_NO_PAD.encode(with(|c| c["exp"] = json!(NOW + 99999)).to_string());
                format!("{}.{}.{}", p[0], changed, p[2])
            }, Refusal::BadSignature),
            (k.sign(&with(|c| c["exp"] = json!(NOW - 61))), Refusal::Expired),
            (k.sign(&with(|c| c["nbf"] = json!(NOW + 61))), Refusal::NotYetValid),
            (k.sign(&with(|c| c["iat"] = json!(NOW + 61))), Refusal::NotYetValid),
            (k.sign(&with(|c| c["iss"] = json!("https://other-team.cloudflareaccess.com"))), Refusal::WrongIssuer),
            (k.sign(&with(|c| c["iss"] = json!("spring-boat-13da.cloudflareaccess.com"))), Refusal::WrongIssuer),
            (k.sign(&with(|c| c["aud"] = json!(["other-aud"]))), Refusal::WrongAudience),
            (k.sign(&with(|c| c["aud"] = json!("aud-tag-2"))), Refusal::WrongAudience),
            (k.sign(&with(|c| c.as_object_mut().unwrap().remove("aud").map(|_| ()).unwrap())), Refusal::WrongAudience),
            (k.sign(&with(|c| c["email"] = json!("eve@example.com"))), Refusal::EmailNotAllowed),
            (k.sign(&with(|c| c["email"] = json!("leo@example.com.evil.dev"))), Refusal::EmailNotAllowed),
            (k.sign(&with(|c| c.as_object_mut().unwrap().remove("email").map(|_| ()).unwrap())), Refusal::NoEmail),
            (k.sign(&with(|c| c.as_object_mut().unwrap().remove("exp").map(|_| ()).unwrap())), Refusal::Malformed),
            (k.sign(&with(|c| c["exp"] = json!("tomorrow"))), Refusal::Malformed),
            // alg none and HS256 (an HMAC keyed with the public key's bytes is the classic confusion attack).
            (k.sign_raw(&json!({ "alg": "none", "kid": "k1" }), &claims()), Refusal::BadAlg),
            ({
                let t = k.sign_raw(&json!({ "alg": "none", "kid": "k1" }), &claims());
                let p: Vec<&str> = t.split('.').collect();
                format!("{}.{}.", p[0], p[1])
            }, Refusal::BadAlg),
            (k.sign_raw(&json!({ "alg": "HS256", "kid": "k1" }), &claims()), Refusal::BadAlg),
            (k.sign_raw(&json!({ "alg": "RS512", "kid": "k1" }), &claims()), Refusal::BadAlg),
            (k.sign_raw(&json!({ "alg": "RS256" }), &claims()), Refusal::Malformed),
            (k.sign_raw(&json!({ "alg": "RS256", "kid": "k1", "crit": ["b64"] }), &claims()), Refusal::Malformed),
        ];
        for (i, (t, want)) in cases.into_iter().enumerate() {
            assert_eq!(v.verify(&t, &s, NOW).await, Err(want), "case {i}");
        }
        // Inside the leeway: still valid.
        assert!(v.verify(&k.sign(&with(|c| c["exp"] = json!(NOW - 59))), &s, NOW).await.is_ok());
        assert!(v.verify(&k.sign(&with(|c| c["nbf"] = json!(NOW + 59))), &s, NOW).await.is_ok());
    }

    #[tokio::test]
    async fn unknown_kid_fetches_again_but_rate_limited() {
        let k1 = TestKey::new("k1");
        let k2 = TestKey::new("k2");
        let (v, calls, body) = setup(&[&k1]);
        let s = settings();
        assert!(v.verify(&k1.sign(&claims()), &s, NOW).await.is_ok());
        // Cloudflare rotated: k2 is new. Within MIN_FETCH_GAP of the first fetch it isn't fetched again.
        *body.lock() = Ok(jwks(&[&k1, &k2]));
        assert_eq!(v.verify(&k2.sign(&claims()), &s, NOW).await, Err(Refusal::UnknownKey));
        // Many tokens with made-up key ids: still no new fetch.
        for i in 0..20 {
            let t = k1.sign_raw(&json!({ "alg": "RS256", "kid": format!("x{i}") }), &claims());
            assert_eq!(v.verify(&t, &s, NOW).await, Err(Refusal::UnknownKey));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // Once the gap is over, an unknown key id fetches again and k2 is found.
        *v.last_try.lock() = Some((v.certs_url(&s), Instant::now() - MIN_FETCH_GAP));
        assert!(v.verify(&k2.sign(&claims()), &s, NOW).await.is_ok());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // A key id that is still unknown after the fetch: refused, and no fetch until the gap is over.
        let bogus = TestKey::new("nope");
        assert_eq!(v.verify(&bogus.sign(&claims()), &s, NOW).await, Err(Refusal::UnknownKey));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn fetch_failing_refuses() {
        let k = TestKey::new("k1");
        let body = Arc::new(Mutex::new(Err("connection refused".to_string())));
        let calls = Arc::new(AtomicUsize::new(0));
        let v = fake(body.clone(), calls.clone());
        let s = settings();
        assert_eq!(v.verify(&k.sign(&claims()), &s, NOW).await, Err(Refusal::KeysUnavailable));
        // Failing again within the gap doesn't fetch again.
        assert_eq!(v.verify(&k.sign(&claims()), &s, NOW).await, Err(Refusal::KeysUnavailable));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // An answer with no usable key is a failure too.
        *body.lock() = Ok(r#"{"keys":[{"kid":"k1","kty":"EC","x":"a","y":"b"}]}"#.into());
        *v.last_try.lock() = None;
        assert_eq!(v.verify(&k.sign(&claims()), &s, NOW).await, Err(Refusal::KeysUnavailable));
        *body.lock() = Ok("<html>not json</html>".into());
        *v.last_try.lock() = None;
        assert_eq!(v.verify(&k.sign(&claims()), &s, NOW).await, Err(Refusal::KeysUnavailable));
    }

    #[tokio::test]
    async fn stale_keys_refetched_and_dropped_when_too_old() {
        let k = TestKey::new("k1");
        let (v, calls, body) = setup(&[&k]);
        let s = settings();
        assert!(v.verify(&k.sign(&claims()), &s, NOW).await.is_ok());
        // An hour later the keys are due: the timer's refresh fetches them again.
        let age = |v: &Verifier, d: Duration| {
            let old = v.keys.lock().clone().unwrap();
            *v.keys.lock() = Some(Arc::new(KeySet { url: old.url.clone(), keys: old.keys.clone(), at: Instant::now() - d }));
            *v.last_try.lock() = None;
        };
        age(&v, REFRESH_EVERY);
        v.refresh_if_due(&s).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        v.refresh_if_due(&s).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // Due, and the fetch fails: keys younger than KEYS_MAX_AGE still count...
        *body.lock() = Err("down".into());
        age(&v, REFRESH_EVERY);
        assert!(v.verify(&k.sign(&claims()), &s, NOW).await.is_ok());
        // ...older ones don't.
        age(&v, KEYS_MAX_AGE);
        assert_eq!(v.verify(&k.sign(&claims()), &s, NOW).await, Err(Refusal::KeysUnavailable));
    }

    #[tokio::test]
    async fn another_team_never_uses_cached_keys() {
        let k = TestKey::new("k1");
        let body = Arc::new(Mutex::new(Ok(jwks(&[&k]))));
        let calls = Arc::new(AtomicUsize::new(0));
        let c2 = calls.clone();
        let fetch: Fetch = Arc::new(move |url: String| {
            c2.fetch_add(1, Ordering::SeqCst);
            let b = if url.contains("spring-boat") { body.lock().clone() } else { Err("no".into()) };
            async move { b }.boxed()
        });
        let v = Verifier::with(fetch, None);
        assert!(v.verify(&k.sign(&claims()), &settings(), NOW).await.is_ok());
        let mut s2 = settings();
        s2.team_domain = "other-team.cloudflareaccess.com".into();
        let t = k.sign(&with(|c| c["iss"] = json!("https://other-team.cloudflareaccess.com")));
        assert_eq!(v.verify(&t, &s2, NOW).await, Err(Refusal::KeysUnavailable));
    }

    #[test]
    fn certs_override_only_loopback() {
        assert!(loopback_url("http://127.0.0.1:4000/certs"));
        assert!(!loopback_url("http://127.0.0.1:80@evil.com/"));
        assert!(!loopback_url("https://evil.com/certs"));
        assert!(!loopback_url("http://localhost:4000/certs"));
    }

    #[test]
    fn token_from_header_then_cookie() {
        use hyper::header::HeaderValue;
        let mut h = HeaderMap::new();
        assert_eq!(token_of(&h), None);
        h.append("cookie", HeaderValue::from_static("a=1; CF_Authorization=cookie-token; b=2"));
        assert_eq!(token_of(&h).as_deref(), Some("cookie-token"));
        h.append(TOKEN_HEADER, HeaderValue::from_static("header-token"));
        assert_eq!(token_of(&h).as_deref(), Some("header-token"));
        h.append(TOKEN_HEADER, HeaderValue::from_static("second"));
        assert_eq!(token_of(&h), None);
        let mut h = HeaderMap::new();
        h.append("cookie", HeaderValue::from_static("CF_Authorization=one"));
        h.append("cookie", HeaderValue::from_static("CF_Authorization=two"));
        assert_eq!(token_of(&h), None);
        // The email header alone is no login.
        let mut h = HeaderMap::new();
        h.append("cf-access-authenticated-user-email", HeaderValue::from_static("leo@example.com"));
        assert_eq!(token_of(&h), None);
    }
}
