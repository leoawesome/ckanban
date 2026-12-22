//! The effort Claude Code uses for a model when nothing picks one, by its own rules
//! (https://code.claude.com/docs/en/model-config, "Adjust effort level"). For showing it and for the start of a task's
//! effort step only: runs never get it as `--effort`, Claude Code keeps choosing.
//!
//! The project's settings files count before the user's. In the first file that says something: the level saved for the
//! model (`modelSettings`), else its `effortLevel`, which Claude Code ignores in the user's own file for the newer
//! models. No file does: the model's own default. None: the board can't tell.
//! Left out: managed (company) settings, `maxEffortLevel` caps and `CLAUDE_CODE_EFFORT_LEVEL`.

use std::path::Path;

use serde_json::{Map, Value};

use super::default_model;
use super::install::{self, Dirs};
use super::models::{self, ClaudeModel};
use crate::provider::catalog::EFFORTS;
use crate::runs::model_versions::{KNOWN_VERSIONS, family_version, newer_version};

/// The levels a settings file may hold (`max` is for one session only).
const SAVED: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// What Claude Code documents about a model's effort.
enum Known {
    /// It takes no effort level.
    Without,
    /// `newer`: the user's own top-level `effortLevel` doesn't count for it. `default` None: not documented.
    With { newer: bool, xhigh: bool, default: Option<&'static str> },
}

/// None: a model the board has no rule for.
fn known(full: &str) -> Option<Known> {
    let (family, version) = family_version(full)?;
    let from = |v: &str| !newer_version(v, &version);
    let (first, newer) = match family.as_str() {
        "opus" | "sonnet" => ("4.6", "5.5"),
        "fable" => ("5", "5.2"),
        "haiku" => ("5.5", "5.5"),
        _ => return None,
    };
    if !from(first) {
        return Some(Known::Without);
    }
    let newer_model = from(newer);
    let default = match family.as_str() {
        // "Opus 5.5 and later, Sonnet 5.5 and later", but only these versions of the other two.
        "fable" | "haiku" if newer_model && version != newer => None,
        _ if newer_model => Some("medium"),
        "opus" if version == "4.7" => Some("xhigh"),
        _ => Some("high"),
    };
    Some(Known::With { newer: newer_model, xhigh: version != "4.6", default })
}

fn plain(name: &str) -> String {
    let name = name.trim().to_lowercase();
    name.strip_suffix("[1m]").map(str::to_string).unwrap_or(name)
}

/// The full id `name` means today: an alias by Claude Code's list, else by the built-in versions.
fn full_id(name: &str, list: &[ClaudeModel]) -> String {
    let name = plain(name);
    if let Some(m) = list.iter().find(|m| plain(&m.id) == name) {
        return plain(&m.resolved);
    }
    match KNOWN_VERSIONS.iter().find(|(alias, _)| *alias == name) {
        Some((alias, v)) => format!("claude-{alias}-{}", v.replace('.', "-")),
        None => name,
    }
}

struct File {
    settings: Value,
    /// `~/.claude/settings.json`.
    user: bool,
}

impl File {
    /// The level saved for `full`: its exact name first, then any id of the same model.
    fn saved(&self, full: &str) -> Option<&str> {
        let rows = self.settings.get("modelSettings")?.as_object()?;
        let version = family_version(full);
        let row = rows.iter().find(|(k, _)| plain(k) == full).or_else(|| rows.iter().find(|(k, _)| version.is_some() && family_version(k) == version));
        level(row?.1)
    }
}

fn level(v: &Value) -> Option<&str> {
    v.get("effortLevel").and_then(Value::as_str).filter(|l| SAVED.contains(l))
}

fn effort_of(full: &str, files: &[File]) -> Option<String> {
    let known = known(full);
    if matches!(known, Some(Known::Without)) {
        return None;
    }
    for f in files {
        let found = f.saved(full).or_else(|| match (f.user, &known) {
            (true, Some(Known::With { newer: false, .. })) | (false, _) => level(&f.settings),
            _ => None,
        });
        if let Some(l) = found {
            let lower = l == "xhigh" && matches!(known, Some(Known::With { xhigh: false, .. }));
            return Some(if lower { "high" } else { l }.into());
        }
    }
    match known {
        Some(Known::With { default, .. }) => default.map(str::to_string),
        _ => None,
    }
}

/// The settings files and model list, read once for one answer.
pub struct ClaudeDefaults {
    /// The model Claude Code's settings pick for a new chat in this folder.
    pub model: Option<String>,
    files: Vec<File>,
    list: Vec<ClaudeModel>,
}

impl ClaudeDefaults {
    /// `project`: the board's folder. Blocking (a few small files).
    pub fn read(d: &Dirs, project: Option<&Path>) -> ClaudeDefaults {
        let list = models::kept().map(|l| l.to_vec()).unwrap_or_default();
        Self::with(d, project, list)
    }

    fn with(d: &Dirs, project: Option<&Path>, list: Vec<ClaudeModel>) -> ClaudeDefaults {
        let own = project.into_iter().flat_map(|p| ["settings.local.json", "settings.json"].map(|f| (p.join(".claude").join(f), false)));
        let files = own.chain([(install::settings_file(d), true)]).filter_map(|(f, user)| install::read_json(&f).map(|settings| File { settings, user })).collect();
        ClaudeDefaults { model: default_model::configured(d, project, &Default::default()), files, list }
    }

    /// The effort of a run on `model`; None there: the user's own model, else the one Claude Code picks by itself.
    pub fn effort(&self, model: Option<&str>) -> Option<String> {
        effort_of(&self.full(model)?, &self.files)
    }

    fn full(&self, model: Option<&str>) -> Option<String> {
        Some(match model.or(self.model.as_deref()) {
            Some(m) => full_id(m, &self.list),
            None => plain(&self.list.iter().find(|m| m.usual)?.resolved),
        })
    }

    /// The model of a run that names none: the user's own, else the one Claude Code picks by itself (None: not known).
    pub fn usual_model(&self) -> Option<String> {
        self.model.clone().or_else(|| Some(self.list.iter().find(|m| m.usual)?.resolved.clone()))
    }

    /// The effort levels `model` takes (none for an older model without them; every level for one the board has no rule for).
    pub fn offered(&self, model: Option<&str>) -> Vec<String> {
        let known = self.full(model).as_deref().and_then(known);
        let (none, xhigh) = match known {
            Some(Known::Without) => (true, false),
            Some(Known::With { xhigh, .. }) => (false, xhigh),
            None => (false, true),
        };
        EFFORTS.iter().filter(|e| !none && (xhigh || **e != "xhigh")).map(|e| e.to_string()).collect()
    }

    /// Model name → effort for every name the board knows (aliases and full ids), without the ones it can't tell.
    pub fn efforts(&self) -> Map<String, Value> {
        let listed = self.list.iter().flat_map(|m| [m.id.as_str(), m.resolved.as_str()]);
        let names = KNOWN_VERSIONS.iter().map(|(alias, _)| *alias).chain(listed).chain(self.model.as_deref());
        names.filter_map(|n| Some((plain(n), self.effort(Some(n))?.into()))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn defaults(user: Value, project: Option<Value>) -> ClaudeDefaults {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("board");
        std::fs::create_dir_all(folder.join(".claude")).unwrap();
        std::fs::write(dir.path().join("settings.json"), user.to_string()).unwrap();
        if let Some(p) = project {
            std::fs::write(folder.join(".claude/settings.json"), p.to_string()).unwrap();
        }
        let list = models::parse(&json!([
            { "value": "default", "resolvedModel": "claude-opus-5-6" },
            { "value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6" },
            { "value": "saga", "resolvedModel": "claude-saga-6", "displayName": "Saga 6" },
            { "value": "claude-opus-4-8", "resolvedModel": "claude-opus-4-8", "displayName": "Opus 4.8", "overflow": true },
        ]));
        ClaudeDefaults::with(&Dirs { config_dir: Some(dir.path().into()), ..Default::default() }, Some(&folder), list)
    }

    fn of(d: &ClaudeDefaults, model: &str) -> String {
        d.effort(Some(model)).unwrap_or("-".into())
    }

    #[test]
    fn newer_models_ignore_the_users_effort_level() {
        let d = defaults(json!({ "effortLevel": "xhigh" }), None);
        for m in ["opus", "OPUS[1m]", "claude-opus-5-5", "claude-opus-5-6-20261201", "sonnet", "claude-sonnet-5-6", "haiku", "fable"] {
            assert_eq!(of(&d, m), "medium", "{m}");
        }
        for m in ["claude-opus-4-8", "claude-opus-5", "claude-fable-5-1", "claude-sonnet-5"] {
            assert_eq!(of(&d, m), "xhigh", "{m}");
        }
        // Opus 4.6 has no xhigh; Haiku 4.5 has no effort at all.
        assert_eq!(of(&d, "claude-opus-4-6"), "high");
        assert_eq!(of(&d, "claude-haiku-4-5-20251001"), "-");
        // Nothing picks a model: the one Claude Code picks by itself.
        assert_eq!(d.effort(None).as_deref(), Some("medium"));
    }

    #[test]
    fn a_model_offers_only_the_levels_it_takes() {
        let d = defaults(json!({}), None);
        let of = |m: &str| d.offered(Some(m)).join(" ");
        for m in ["opus", "claude-opus-5-6", "fable", "saga"] {
            assert_eq!(of(m), "low medium high xhigh max", "{m}");
        }
        assert_eq!(of("claude-opus-4-6"), "low medium high max");
        assert_eq!(of("claude-haiku-4-5-20251001"), "");
        assert_eq!(d.usual_model().as_deref(), Some("claude-opus-5-6"));
    }

    #[test]
    fn with_no_settings_each_model_has_its_own_default() {
        let d = defaults(json!({}), None);
        for (m, want) in [("opus", "medium"), ("claude-opus-4-7", "xhigh"), ("claude-opus-4-8", "high"), ("claude-sonnet-4-6", "high"), ("claude-fable-5-1", "high")] {
            assert_eq!(of(&d, m), want, "{m}");
        }
        // Not documented, or a name the board doesn't know: no level is claimed.
        for m in ["saga", "claude-fable-5-3", "claude-haiku-5-6", "opusplan", "my-gateway-model"] {
            assert_eq!(of(&d, m), "-", "{m}");
        }
        assert!(!d.efforts().contains_key("saga"));
        assert_eq!(d.efforts()["claude-opus-5-6"], "medium");
    }

    #[test]
    fn a_level_saved_for_one_model_counts_only_for_it() {
        let d = defaults(json!({ "model": "claude-opus-4-8", "effortLevel": "low", "modelSettings": { "claude-opus-5-6": { "effortLevel": "high" }, "claude-saga-6": { "effortLevel": "low" }, "claude-sonnet-5-5": { "effortLevel": "max" } } }), None);
        assert_eq!((of(&d, "opus").as_str(), of(&d, "claude-opus-5-5").as_str(), of(&d, "saga").as_str()), ("high", "medium", "low"));
        // `max` can't be saved, so Claude Code passes over it.
        assert_eq!(of(&d, "claude-sonnet-5-5"), "medium");
        assert_eq!(d.effort(None).as_deref(), Some("low"));
    }

    #[test]
    fn the_projects_file_counts_for_every_model_and_before_the_users() {
        let d = defaults(json!({ "modelSettings": { "claude-opus-5-6": { "effortLevel": "high" } } }), Some(json!({ "effortLevel": "low" })));
        assert_eq!((of(&d, "opus").as_str(), of(&d, "haiku").as_str()), ("low", "low"));
    }
}
