//! The "changed outside Claude's edits" check at a run's end (`editCheck` on the ticket): the files the ticket really
//! changed (what the Changes tab compares) against the files its runs named in their own Edit, Write and NotebookEdit
//! calls (the activity log digest). A run's summary is written from what Claude remembers doing, so a file changed
//! some other way (a script, a formatter, a move, a command) may go unmentioned; the card shows a quiet note and the
//! ticket lists the files. Lockfiles are skipped: installs rewrite them as a side effect on most runs.
//!
//! `{at, outside: [file], moreOutside, unchanged: [file], moreUnchanged}`: `outside` changed without an edit call
//! naming them, `unchanged` were named in an edit call but show no change now. Null when both are empty.

use std::collections::HashSet;

use serde_json::{Value, json};

/// Files named in each list; the rest is counted in `moreOutside` / `moreUnchanged`.
pub const SHOWN: usize = 50;

/// Lockfile names: rewritten by installs, never worth a note.
const LOCKFILES: &[&str] = &[
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "Gemfile.lock",
    "poetry.lock",
    "Pipfile.lock",
    "uv.lock",
    "composer.lock",
    "go.sum",
    "flake.lock",
    "Package.resolved",
    "Podfile.lock",
    "mix.lock",
    "pubspec.lock",
    "deno.lock",
];

/// Whether `path` (from the project folder) is a lockfile.
pub fn is_lockfile(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    LOCKFILES.contains(&name)
}

/// One changed file: its path and, for a rename, the old one.
pub struct Changed {
    pub path: String,
    pub old_path: Option<String>,
}

/// The ticket's `editCheck`. `edited` are the edit calls' files as paths from the project folder; `complete` is false
/// when the changed list was cut short (a very large change), so an edited file missing from it may still have
/// changed and `unchanged` is left empty. `own`, when given, are the files that still differ from the base branch: the
/// Changes tab can hold other people's work (a main ticket's copy took in the main version; a pull request into
/// another branch is compared with that branch), which no run of this ticket made, so only these can be `outside`.
pub fn check_value(changed: &[Changed], edited: &[String], own: Option<&HashSet<String>>, complete: bool, at: &str) -> Value {
    let edited_set: HashSet<&str> = edited.iter().map(String::as_str).collect();
    let mut outside: Vec<String> = changed
        .iter()
        .filter(|c| !edited_set.contains(c.path.as_str()) && !is_lockfile(&c.path) && own.is_none_or(|o| o.contains(&c.path)))
        .map(|c| c.path.clone())
        .collect();
    outside.sort();
    outside.dedup();
    let mut unchanged: Vec<String> = Vec::new();
    if complete {
        let seen: HashSet<&str> = changed.iter().flat_map(|c| std::iter::once(c.path.as_str()).chain(c.old_path.as_deref())).collect();
        unchanged = edited.iter().filter(|e| !seen.contains(e.as_str()) && !is_lockfile(e)).cloned().collect();
        unchanged.sort();
        unchanged.dedup();
    }
    if outside.is_empty() && unchanged.is_empty() {
        return Value::Null;
    }
    let more_out = outside.len().saturating_sub(SHOWN);
    let more_un = unchanged.len().saturating_sub(SHOWN);
    outside.truncate(SHOWN);
    unchanged.truncate(SHOWN);
    json!({ "at": at, "outside": outside, "moreOutside": more_out, "unchanged": unchanged, "moreUnchanged": more_un })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ch(path: &str) -> Changed {
        Changed { path: path.into(), old_path: None }
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn everything_edited_is_null() {
        assert_eq!(check_value(&[ch("a.ts"), ch("b/c.ts")], &s(&["a.ts", "b/c.ts"]), None, true, "t"), Value::Null);
        assert_eq!(check_value(&[], &[], None, true, "t"), Value::Null);
    }

    #[test]
    fn changed_without_an_edit_and_edited_without_a_change() {
        let v = check_value(&[ch("a.ts"), ch("gen/out.json"), ch("z.ts")], &s(&["a.ts", "gone.ts"]), None, true, "now");
        assert_eq!(v, json!({ "at": "now", "outside": ["gen/out.json", "z.ts"], "moreOutside": 0, "unchanged": ["gone.ts"], "moreUnchanged": 0 }));
    }

    #[test]
    fn lockfiles_are_skipped_both_ways() {
        let v = check_value(&[ch("bun.lock"), ch("rust/Cargo.lock"), ch("web/package-lock.json")], &s(&["yarn.lock"]), None, true, "t");
        assert_eq!(v, Value::Null);
        assert!(!is_lockfile("src/lock.ts"));
        assert!(is_lockfile("go.sum"));
    }

    #[test]
    fn a_rename_counts_its_old_name_as_changed() {
        let moved = Changed { path: "new.ts".into(), old_path: Some("old.ts".into()) };
        let v = check_value(&[moved], &s(&["old.ts", "new.ts"]), None, true, "t");
        assert_eq!(v, Value::Null);
    }

    #[test]
    fn a_cut_short_list_names_no_unchanged_files() {
        let v = check_value(&[ch("a.ts")], &s(&["b.ts"]), None, false, "t");
        assert_eq!(v["outside"], json!(["a.ts"]));
        assert_eq!(v["unchanged"], json!([]));
        assert_eq!(check_value(&[ch("a.ts")], &s(&["a.ts", "b.ts"]), None, false, "t"), Value::Null);
    }

    #[test]
    fn work_taken_in_from_the_main_version_is_not_outside() {
        let own: HashSet<String> = ["mine.ts".to_string()].into();
        let v = check_value(&[ch("mine.ts"), ch("merged/other.ts")], &[], Some(&own), true, "t");
        assert_eq!(v["outside"], json!(["mine.ts"]));
        // Everything already in the main version: nothing to flag; an edited file the copy changed isn't "unchanged".
        let none: HashSet<String> = HashSet::new();
        assert_eq!(check_value(&[ch("mine.ts"), ch("merged/other.ts")], &s(&["mine.ts"]), Some(&none), true, "t"), Value::Null);
    }

    #[test]
    fn long_lists_are_counted_past_the_shown_ones() {
        let many: Vec<Changed> = (0..SHOWN + 3).map(|i| ch(&format!("f{i:03}.ts"))).collect();
        let v = check_value(&many, &[], None, true, "t");
        assert_eq!(v["outside"].as_array().unwrap().len(), SHOWN);
        assert_eq!(v["moreOutside"], json!(3));
    }
}
