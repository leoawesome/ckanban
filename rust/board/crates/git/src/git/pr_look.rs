//! A look at one pull request for a follow-up that waits for it (`runloop/followup_waits.rs`), the ticket's own or
//! anybody's: is it merged or closed, are its checks finished, who reviewed it. Only names, states and times are kept:
//! nothing somebody wrote in the pull request reaches an AI from here.

use std::time::Duration;

use serde_json::Value;

use super::cmd::run;
use super::ops::{s, set};
use super::pr::{PR_FIELDS, parse_pr_status};

/// A `gh` that hangs (no network) gives up after this.
const LOOK_TIMEOUT: Duration = Duration::from_secs(30);

/// One submitted review.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Review {
    pub by: String,
    /// APPROVED, CHANGES_REQUESTED or COMMENTED.
    pub state: String,
    pub at: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Look {
    /// The status the board keeps for a ticket's own pull request (`parse_pr_status`): state, checks, head commit.
    pub pr: Value,
    /// When it was merged or closed.
    pub ended_at: Option<String>,
    /// When its latest check finished.
    pub checks_at: Option<String>,
    /// Submitted reviews, oldest first, without the author's own answers in a review thread.
    pub reviews: Vec<Review>,
}

impl Look {
    pub fn state(&self) -> &str {
        s(&self.pr, "state").unwrap_or("")
    }
    pub fn head(&self) -> &str {
        s(&self.pr, "head").unwrap_or("")
    }
    pub fn count(&self, k: &str) -> usize {
        self.pr.get(k).and_then(Value::as_u64).unwrap_or(0) as usize
    }
    pub fn checks(&self) -> usize {
        self.pr.get("checks").and_then(Value::as_array).map_or(0, Vec::len)
    }
    /// It has checks and none is still going.
    pub fn checks_done(&self) -> bool {
        self.checks() > 0 && self.count("pending") == 0
    }
}

/// The plain link of a pull request (`https://github.com/o/r/pull/4/files?x` gives `.../pull/4`) and its number; None
/// for anything else.
pub fn pr_link(text: &str) -> Option<(String, u64)> {
    static RE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^(https://[A-Za-z0-9.-]+/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)/pull/([0-9]{1,9}))(?:[/?#]\S*)?$").unwrap());
    let c = RE.captures(text.trim())?;
    if [&c[2], &c[3]].iter().any(|p| matches!(*p, "." | "..")) {
        return None;
    }
    Some((c[1].to_string(), c[4].parse().ok()?))
}

/// A GitHub login with only the characters a login has.
fn login(v: Option<&Value>) -> String {
    let name: String = v.and_then(|a| s(a, "login")).unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).take(40).collect();
    if name.is_empty() { "somebody".into() } else { name }
}

pub fn parse_look(url: &str, raw: &Value, now: &str) -> Look {
    let pr = parse_pr_status(url, raw, now);
    let author = raw.get("author").and_then(|a| s(a, "login")).unwrap_or("");
    let mut reviews: Vec<Review> = raw
        .get("reviews")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let state = s(r, "state").filter(|x| matches!(*x, "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED"))?;
            let own = !author.is_empty() && r.get("author").and_then(|a| s(a, "login")) == Some(author);
            (!own).then(|| Review { by: login(r.get("author")), state: state.into(), at: s(r, "submittedAt").unwrap_or("").into() })
        })
        .collect();
    reviews.sort_by(|a, b| a.at.cmp(&b.at));
    let checks_at = pr["checks"].as_array().into_iter().flatten().filter_map(|c| s(c, "at")).max().map(str::to_string);
    let ended_at = set(raw, "mergedAt").or_else(|| set(raw, "closedAt")).map(str::to_string);
    Look { pr, ended_at, checks_at, reviews }
}

/// Why `gh` couldn't look, in plain words.
fn why(stderr: &str) -> String {
    let e = stderr.to_lowercase();
    if e.contains("auth") || e.contains("logged in") || e.contains("log in") || e.contains("http 401") {
        "GitHub is signed out on this computer".into()
    } else if e.contains("could not resolve to") || e.contains("not found") || e.contains("http 404") || e.contains("http 403") {
        "GitHub doesn't show it to the account signed in on this computer".into()
    } else {
        "GitHub couldn't be reached".into()
    }
}

/// Looks with the `gh` command; Err: why it couldn't, in plain words.
pub async fn look_with_gh(url: &str) -> Result<Look, String> {
    let fields = format!("{PR_FIELDS},reviews,author,mergedAt,closedAt");
    let r = tokio::time::timeout(LOOK_TIMEOUT, run(&["gh", "pr", "view", url, "--json", &fields], &std::env::temp_dir(), &[], None)).await;
    let Ok(r) = r else { return Err(why("")) };
    if !r.ok() {
        return Err(why(&r.stderr));
    }
    let raw: Value = serde_json::from_str(&r.stdout).map_err(|_| why(""))?;
    Ok(parse_look(url, &raw, &ckanban_core::time::iso(ckanban_core::time::now_ms())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn links() {
        let link = |t: &str| pr_link(t).map(|(u, n)| format!("{u} {n}"));
        assert_eq!(link("https://github.com/o/r.x/pull/41/files?a=1#b").as_deref(), Some("https://github.com/o/r.x/pull/41 41"));
        assert_eq!(link(" https://github.com/o/r/pull/4 ").as_deref(), Some("https://github.com/o/r/pull/4 4"));
        for bad in ["", "--web", "http://github.com/o/r/pull/4", "https://github.com/../r/pull/4", "https://github.com/o/r/pull/4x", "https://github.com/o/r/issues/4", "https://a@b.com/o/r/pull/4"] {
            assert_eq!(link(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_look_keeps_only_names_states_and_times() {
        let l = parse_look(
            "https://github.com/o/r/pull/4",
            &json!({ "number": 4, "state": "OPEN", "headRefOid": "c", "author": { "login": "leo" },
                "statusCheckRollup": [{ "name": "a", "status": "COMPLETED", "conclusion": "FAILURE", "completedAt": "2026-01-01T10:00:00Z" }, { "name": "b", "status": "COMPLETED", "conclusion": "SUCCESS", "completedAt": "2026-01-01T11:00:00Z" }],
                "reviews": [
                    { "author": { "login": "b<x> y" }, "state": "APPROVED", "submittedAt": "2026-01-02T00:00:00Z", "body": "do this" },
                    { "author": { "login": "a" }, "state": "COMMENTED", "submittedAt": "2026-01-01T00:00:00Z" },
                    { "author": { "login": "leo" }, "state": "COMMENTED", "submittedAt": "2026-01-03T00:00:00Z" },
                    { "author": { "login": "c" }, "state": "PENDING", "submittedAt": null }] }),
            "N",
        );
        assert_eq!(l.reviews.iter().map(|r| r.by.as_str()).collect::<Vec<_>>(), ["a", "bxy"]);
        assert!(l.checks_done() && l.count("failing") == 1 && l.checks() == 2);
        assert_eq!(l.checks_at.as_deref(), Some("2026-01-01T11:00:00Z"));
        assert!(!format!("{l:?}").contains("do this"));
    }

    #[test]
    fn why_it_cannot_look() {
        assert_eq!(why("To get started with GitHub CLI, please run:  gh auth login"), "GitHub is signed out on this computer");
        assert_eq!(why("GraphQL: Could not resolve to a PullRequest"), "GitHub doesn't show it to the account signed in on this computer");
        assert_eq!(why("error connecting to api.github.com"), "GitHub couldn't be reached");
    }
}
