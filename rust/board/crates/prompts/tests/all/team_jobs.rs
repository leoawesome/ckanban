//! Who does a background job and on what, and the team's half of deleting a teammate: the plan with every value before
//! and after, done, done again, and taken back.

use std::fs;
use std::path::Path;
use std::sync::Arc;

use ckanban_board_base::provider::choice::{self, AiInfo};
use ckanban_board_prompts::team::Team;
use ckanban_board_prompts::team::ai::AiSource;
use ckanban_board_prompts::team::jobs::{JobRun, JobSeat};
use ckanban_board_prompts::team::layers::Level;
use ckanban_board_prompts::team::moving::MOVED_FILE;
use ckanban_board_prompts::team::removal::Takers;
use serde_json::{Value, json};

fn write(p: &Path, v: Value) {
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
}

fn read(p: &Path) -> Value {
    fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

/// Every AI set up but Grok; Gemini has a light model.
struct Ais(Vec<&'static str>);
impl AiSource for Ais {
    fn ais(&self) -> Vec<AiInfo> {
        let mut list = choice::offline_ais();
        for a in &mut list {
            a.ready = self.0.contains(&a.id);
            a.why = (!a.ready).then(|| format!("{} isn't signed in.", a.id));
            if a.id == "gemini" {
                let m = |id: &str, default: bool| json!({ "id": id, "label": id, "efforts": ["low", "high"], "default": default, "defaultEffort": "high" });
                *a = AiInfo::from_json(&json!({ "id": "gemini", "ready": a.ready, "atLimit": false, "models": [m("gemini-4-pro", true), m("gemini-4-flash", false)] })).unwrap();
            }
        }
        list
    }
}

struct World {
    tmp: tempfile::TempDir,
    team: Team,
}

impl World {
    fn at(&self, f: &str) -> std::path::PathBuf {
        self.tmp.path().join(f)
    }
    fn run(&self, slug: Option<&str>, job: &str) -> JobRun {
        self.team.job_run(slug, job)
    }
    fn seat(&self, slug: Option<&str>, job: &str) -> JobSeat {
        match self.run(slug, job) {
            JobRun::On(s) => *s,
            other => panic!("{job}: {other:?}"),
        }
    }
    fn texts(&self) -> Vec<Value> {
        ["huddle-presets.json", "teammates.json", "huddle-templates.json", "profiles/a/profile.json", "profiles/b/profile.json", "profiles/b/huddle-presets.json"].iter().map(|f| read(&self.at(f))).collect()
    }
}

/// Boards a and b; @claude (the default), @gem on Gemini, @hoot on Codex and @nova on Claude B for both, b with its own
/// version of @nova.
fn world(ready: &[&'static str]) -> World {
    let tmp = tempfile::tempdir().unwrap();
    let r = tmp.path();
    for b in ["a", "b"] {
        write(&r.join(format!("profiles/{b}/profile.json")), json!({ "name": b, "slug": b, "path": "/tmp/x", "createdAt": "2026-11-01T00:00:00.000Z" }));
    }
    let t = |name: &str, ai: &str, own: bool| json!({ "name": name, "prompt": "Help.", "provider": ai, "providerPicked": true, "aiOf": own.then_some(ai), "odd": 1 });
    let mut nova = t("nova", "claude", false);
    nova["account"] = json!("b");
    write(&r.join("huddle-presets.json"), json!([t("claude", "claude", true), t("gem", "gemini", true), t("hoot", "codex", true), nova]));
    write(&r.join("profiles/b/huddle-presets.json"), json!([t("nova", "claude", false)]));
    write(&r.join("teammates.json"), json!({ "default": "claude", "jobs": { "alerts": "claude", "small": "claude" } }));
    write(&r.join(MOVED_FILE), json!({ "version": 1, "at": "2026-11-01T00:00:00.000Z", "boards": ["a", "b"], "left": [] }));
    let team = Team::new(r);
    team.set_ais(Arc::new(Ais(ready.to_vec())));
    World { tmp, team }
}

#[test]
fn a_job_runs_on_its_teammate_s_ai_with_a_light_model() {
    let w = world(&["claude", "codex", "gemini"]);
    let s = w.seat(Some("a"), "small");
    assert_eq!((s.name.as_str(), s.ai, s.model, s.effort), ("claude", "claude", None, None), "Claude's calls keep their own model");
    w.team.set_job("a", "small", "gem", Level::Board).unwrap();
    let s = w.seat(Some("a"), "small");
    assert_eq!((s.name.as_str(), s.ai, s.model.as_deref(), s.effort.as_deref()), ("gem", "gemini", Some("gemini-4-flash"), Some("low")));
    assert_eq!(w.seat(Some("b"), "small").name, "claude", "only board a's");
    w.team.set_job("a", "alerts", "nova", Level::Board).unwrap();
    assert_eq!(w.seat(None, "alerts").ai, "claude", "obsolete pin has no effect");
    let s = w.seat(None, "alerts");
    assert_eq!((s.name.as_str(), &s.card["name"]), ("nova", &json!("nova")), "alerts is one for all boards");
}

#[test]
fn codex_cannot_take_general_small_jobs() {
    let w = world(&["claude", "codex", "gemini"]);
    for (job, level) in [("small", Level::Board), ("small", Level::Global)] {
        let e = w.team.set_job("a", job, "hoot", level).unwrap_err();
        assert!(e.status == 409 && e.message.contains("text from outside") && e.message.contains("Codex"), "{}", e.message);
    }
    // Named anyway (its AI was switched since, or the file was edited): passed over for the default.
    write(&w.at("teammates.json"), json!({ "default": "claude", "jobs": { "alerts": "hoot", "small": "hoot" } }));
    assert_eq!((w.seat(None, "alerts").name, w.seat(Some("a"), "small").name), ("hoot".into(), "claude".into()));
    // The default can't either: the first other one that is set up.
    write(&w.at("teammates.json"), json!({ "default": "hoot", "jobs": {} }));
    assert_eq!(w.seat(Some("a"), "small").ai, "claude");
    let only_gemini = world(&["codex", "gemini"]);
    write(&only_gemini.at("teammates.json"), json!({ "default": "hoot", "jobs": {} }));
    assert_eq!(only_gemini.seat(Some("a"), "small").name, "gem");
}

#[test]
fn a_job_is_off_with_the_reason_when_nobody_can_do_it() {
    // Only Codex signed in: the others are there, but not set up.
    let w = world(&["codex"]);
    let JobRun::Off(why) = w.run(Some("a"), "small") else { panic!("not off") };
    assert_eq!(why, "@claude does this job, but claude isn't signed in.");
    write(&w.at("huddle-presets.json"), json!([{ "name": "hoot", "prompt": "Help.", "provider": "codex", "aiOf": "codex" }]));
    write(&w.at("profiles/b/huddle-presets.json"), json!([]));
    write(&w.at("teammates.json"), json!({ "default": "hoot", "jobs": { "alerts": "hoot", "small": "hoot" } }));
    assert_eq!(w.seat(None, "alerts").ai, "codex");
    {
        let (slug, job) = (Some("a"), "small");
        let JobRun::Off(why) = w.run(slug, job) else { panic!("not off") };
        assert!(why.contains("text from outside"), "{why}");
        assert_eq!(w.team.job_of(slug, job), None);
    }
    // Nobody yet, or not moved: the older setting.
    write(&w.at("huddle-presets.json"), json!([]));
    write(&w.at("teammates.json"), json!({}));
    assert_eq!((w.run(Some("a"), "small"), w.run(None, "alerts")), (JobRun::Settings, JobRun::Settings));
    fs::remove_file(w.at(MOVED_FILE)).unwrap();
    assert_eq!(w.run(None, "alerts"), JobRun::Settings);
}

#[test]
fn somebody_picked_for_a_job_does_it_without_a_default() {
    let w = world(&["claude"]);
    write(&w.at("huddle-presets.json"), json!([{ "name": "solo", "prompt": "Help.", "provider": "claude" }]));
    write(&w.at("profiles/b/huddle-presets.json"), json!([]));
    write(&w.at("teammates.json"), json!({}));
    assert_eq!(w.run(Some("a"), "small"), JobRun::Settings);
    w.team.set_job("a", "small", "solo", Level::Board).unwrap();
    assert_eq!(w.seat(Some("a"), "small").name, "solo");
    // Not its board's last one: that board works on its AI settings.
    let t = w.team.delete_target("a", "solo", None, false).unwrap();
    let h = w.team.holds(&t);
    assert_eq!((h.small_on, h.last_on), (vec!["a".to_string()], Vec::<String>::new()));
}

#[test]
fn deleting_changes_every_place_that_names_it_once_and_comes_back_whole() {
    let w = world(&["claude", "codex", "gemini"]);
    write(&w.at("huddle-templates.json"), json!([
        { "name": "pair", "roster": [{ "preset": "nova" }, { "preset": "gem", "lead": true }], "odd": 1 },
        { "name": "alone", "roster": [{ "preset": "nova" }] },
        { "name": "others", "roster": [{ "preset": "gem" }] },
    ]));
    write(&w.at("teammates.json"), json!({ "default": "nova", "jobs": { "alerts": "nova", "small": "nova" } }));
    write(&w.at("profiles/a/profile.json"), json!({ "name": "a", "slug": "a", "path": "/tmp/x", "createdAt": "x", "defaultTeammate": "nova", "teammateJobs": { "small": "nova" }, "odd": 1 }));
    // What it learned on board a goes along; the lines for all boards stay, as b's @nova reads them too.
    for f in ["huddle-notes/nova.md", "profiles/a/huddle-notes/nova.md"] {
        fs::create_dir_all(w.at(f).parent().unwrap()).unwrap();
        fs::write(w.at(f), "# n\n\n- Knows the footer. <!-- by you -->\n").unwrap();
    }
    let before = w.texts();

    // From board a: gone for all boards, b keeps its own version and is said to have it as its default now.
    let t = w.team.delete_target("a", "nova", None, false).unwrap();
    assert_eq!((t.level, t.boards.clone(), t.reset, t.with_own), (Level::Global, vec!["a".to_string()], false, false));
    let h = w.team.holds(&t);
    assert!(h.default_everywhere && h.alerts && h.small && h.default_on == ["a"] && h.small_on == ["a"] && h.last_on.is_empty(), "{h:?}");
    assert_eq!(w.team.takers(&t, Some("a"), Some("small")), ["claude", "gem"], "nobody on Codex");
    assert_eq!(w.team.takers(&t, Some("a"), None), ["claude", "gem", "hoot"]);
    let to = Takers { default: Some("claude".into()), alerts: Some("gem".into()), small: Some("claude".into()), small_on: [("a".to_string(), "gem".to_string())].into() };
    let plan = w.team.plan_removal(&t, &to).unwrap();
    assert_eq!(w.texts(), before, "a plan changes nothing");
    let check = |w: &World| {
        assert_eq!(read(&w.at("teammates.json")), json!({ "default": "claude", "jobs": { "alerts": "gem", "small": "claude" } }));
        let a = read(&w.at("profiles/a/profile.json"));
        assert_eq!((&a["defaultTeammate"], &a["teammateJobs"], &a["odd"]), (&json!("claude"), &json!({ "small": "gem" }), &json!(1)));
        let b = read(&w.at("profiles/b/profile.json"));
        assert_eq!((&b["defaultTeammate"], &b["teammateJobs"]), (&json!("nova"), &json!({ "small": "nova" })));
        let squads = read(&w.at("huddle-templates.json"));
        assert_eq!(squads.as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect::<Vec<_>>(), ["pair", "others"]);
        assert_eq!(squads[0]["roster"], json!([{ "preset": "gem", "lead": true }]));
        assert!(!read(&w.at("huddle-presets.json")).to_string().contains("nova"));
        assert_eq!((w.at("huddle-notes/nova.md").exists(), w.at("profiles/a/huddle-notes/nova.md").exists()), (true, false));
    };
    w.team.apply_removal("a", "nova", Level::Global, &plan).unwrap();
    check(&w);
    // Again, as after a stop halfway.
    w.team.apply_removal("a", "nova", Level::Global, &plan).unwrap();
    check(&w);
    assert!(!w.team.name_taken(&plan), "b's own version is another one");

    // The user picked somebody else for the alerts since: that stays. The rest is as it was.
    w.team.set_job("a", "alerts", "claude", Level::Global).unwrap();
    for _ in 0..2 {
        w.team.undo_removal("a", Level::Global, &mut [plan.clone()], 0).unwrap();
        assert_eq!(read(&w.at("teammates.json")), json!({ "default": "nova", "jobs": { "alerts": "claude", "small": "nova" } }));
        assert!(fs::read_to_string(w.at("profiles/a/huddle-notes/nova.md")).unwrap().contains("Knows the footer."));
        let row = read(&w.at("huddle-presets.json")).as_array().unwrap().iter().find(|r| r["name"] == "nova").cloned().unwrap();
        assert_eq!((&row["odd"], &row["account"]), (&json!(1), &json!("b")), "also what this version doesn't know");
        let a = read(&w.at("profiles/a/profile.json"));
        assert_eq!((&a["defaultTeammate"], &a["teammateJobs"]), (&json!("nova"), &json!({ "small": "nova" })));
        let squads = read(&w.at("huddle-templates.json"));
        let mut names: Vec<&str> = squads.as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["alone", "others", "pair"]);
    }
    assert!(w.team.name_taken(&plan));
}

#[test]
fn a_board_s_own_version_only_goes_back_and_the_last_one_is_known() {
    let w = world(&["claude", "codex", "gemini"]);
    let t = w.team.delete_target("b", "nova", Some("board"), false).unwrap();
    assert!(t.reset && w.team.holds(&t) == Default::default());
    let t = w.team.delete_target("b", "nova", None, false).unwrap();
    assert_eq!((t.level, t.with_own, t.boards), (Level::Global, true, vec!["a".to_string(), "b".to_string()]), "asked on b: its version goes too");
    let t = w.team.delete_target("b", "nova", None, true).unwrap();
    assert!(t.reset, "the older route takes just the level in effect");
    assert_eq!(w.team.delete_target("a", "main", None, false).unwrap_err().status, 404);
    assert_eq!(w.team.delete_target("a", "nova", Some("board"), false).unwrap_err().status, 404);
    assert_eq!(w.team.delete_target("a", "nova", Some("attic"), false).unwrap_err().status, 400);

    write(&w.at("huddle-presets.json"), json!([{ "name": "lone", "prompt": "Help.", "provider": "claude" }]));
    write(&w.at("teammates.json"), json!({ "default": "lone", "jobs": {} }));
    let t = w.team.delete_target("a", "lone", None, false).unwrap();
    assert_eq!(w.team.holds(&t).last_on, ["a"], "b has its own @nova");
}

#[test]
fn codex_can_take_alerts_without_taking_small_jobs() {
    let w = world(&["claude", "codex"]);
    w.team.set_job("a", "alerts", "hoot", Level::Global).unwrap();
    assert_eq!(w.seat(None, "alerts").ai, "codex");
    assert!(w.team.set_job("a", "small", "hoot", Level::Global).is_err());
}
