use super::*;
use serde_json::json;
fn profile(name: &str, a: &str) -> Profile {
    Profile {
        name: name.into(),
        label: name.into(),
        does: String::new(),
        agent: Agent {
            provider: a.into(),
            model: None,
            effort: None,
        },
    }
}
fn put(s: &Store, r: u64, id: Option<&str>, p: Profile) -> io::Result<String> {
    s.put(r, id, p, &[])
}

#[test]
fn fresh_empty_and_corrupt_are_distinct() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let s = Store::new(root);
    assert!(s.list(None).is_err());
    s.initialize()?;
    assert!(!s.list(None)?.upgraded);
    save(&root.join("profiles/red/profile.json"), &json!({"provider":"gemini"}))?;
    save(&root.join("huddle-presets.json"), &json!([{"aiOf":"grok","name":"grok"}]))?;
    save(&root.join("avatars.json"), &json!({"grok":{"name":"Grok"}}))?;
    s.initialize()?;
    assert!(s.list(Some("red"))?.bots.is_empty());
    let old: Agent = serde_json::from_value(json!({"provider":"claude","account":"gone"}))?;
    assert!(serde_json::to_value(old)?.get("account").is_none());
    let id = put(&s, 1, None, profile("pip", "gemini"))?;
    assert!(put(&s, 2, None, profile("pip", "grok")).is_err());
    assert!(put(&s, 2, Some("unknown"), profile("new", "grok")).is_err());
    assert!(s.get("../", Page::Soul).is_err());
    assert!(s.get(&id, Page::BoardSoul("../")).is_err());
    s.initialize()?;
    assert_eq!(s.list(None)?.bots.len(), 1);
    let file = s.path().join("index.json");
    for bytes in ["{", r#"{"version":42,"bots":[],"enabled":true,"revision":1,"upgraded":true}"#] {
        fs::write(&file, bytes)?;
        assert!(s.initialize().is_err());
        assert_eq!(fs::read_to_string(&file)?, bytes);
    }
    fs::remove_file(file)?;
    assert!(s.initialize().is_err());
    Ok(())
}

#[test]
fn two_boards_crash_replay_recovery_and_user_edit() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let red = root.join("profiles/red");
    let blue = root.join("profiles/blue");
    let s = Store::new(root);
    let files = [
        (
            root.join("teammates.json"),
            json!({"coreAgent":"fox","default":"fox","jobs":{"alerts":"editor","small":"agy"}}),
        ),
        (
            root.join(PRESETS),
            json!([
                {"name":"fox","aiOf":"codex","provider":"codex","label":"Fox","model":"m1","effort":"high","prompt":"personal","renamedFrom":[{"name":"codex","at":"2026"}]},
                {"name":"claude","aiOf":"claude","provider":"claude","account":"home"},
                {"name":"agy","aiOf":"gemini","provider":"gemini"},
                {"name":"editor","prompt":"global edit"},{"name":"codex","prompt":"role"}
            ]),
        ),
        (
            red.join("profile.json"),
            json!({"slug":"red","coreOverride":"claude","teammateJobs":{"small":"editor"}}),
        ),
        (blue.join("profile.json"), json!({"slug":"blue"})),
        (
            red.join(PRESETS),
            json!([
            {"name":"fox","aiOf":"codex","provider":"codex","model":"m2","effort":"low","prompt":"red only"},
            {"name":"claude","aiOf":"claude","provider":"claude","account":"away"},
            {"name":"editor","prompt":"local edit"}]),
        ),
        (
            red.join("schedules/a.json"),
            json!({"id":"a","teammate":"editor","enabled":false,"account":"home"}),
        ),
        (red.join("schedules/b.json"), json!({"id":"b","teammate":"gone","done":true})),
        (
            red.join("tickets/a/ticket.md"),
            json!({"teammate":"agy","status":"running","accountPin":"home","sessionId":"x"}),
        ),
        (blue.join("tickets/b/ticket.md"), json!({"teammate":"fox","status":"queued"})),
        (root.join("floating-ais.json"), json!({"off":[],"order":["teammate:editor"]})),
    ];
    for (path, v) in &files {
        save(path, v)?
    }
    for (dir, n, t) in [
        (root, "fox", "one"),
        (&red, "fox", "two"),
        (&blue, "fox", "three"),
        (root, "editor", "four"),
        (root, "codex", "five"),
        (root, "_all", "shared"),
    ] {
        fs::create_dir_all(dir.join("huddle-notes"))?;
        fs::write(dir.join(format!("huddle-notes/{n}.md")), t)?;
    }
    for stop in ["red", "backed up", "imported", "ready"] {
        assert!(s.stage(|step| if step == stop { Err(bad("simulated loss")) } else { Ok(()) }).is_err());
        assert!(s.list(None).is_err());
    }
    s.initialize()?;
    let r = s.list(Some("red"))?;
    let b = s.list(Some("blue"))?;
    assert!(r.upgraded);
    assert_eq!((r.bots.len(), b.bots.len()), (3, 3));
    let id = &r.bots[0].id;
    assert_eq!(b.default.as_ref(), Some(id));
    assert_eq!(r.default.as_ref(), Some(&r.bots[1].id));
    assert_eq!(r.select(id)?.profile.agent.model.as_deref(), Some("m2"));
    assert_eq!(b.select(id)?.profile.agent.model.as_deref(), Some("m1"));
    for list in [&r, &b] { assert!(serde_json::to_value(&list.bots[1].profile.agent)?.get("account").is_none()); }
    for (page, expected) in [
        (Page::Soul, "personal"),
        (Page::BoardSoul("red"), "red only"),
        (Page::BoardSoul("blue"), ""),
    ] {
        assert!(s.get(id, page)?.text == expected);
    }
    for (slug, prompt) in [("red", "local edit"), ("blue", "global edit")] {
        let roles = s.roles(slug)?;
        assert!(roles.iter().any(|r| r.name == "editor" && r.prompt == prompt));
        assert!(!roles.iter().any(|r| r.name == "fox"));
    }
    assert_eq!(s.owner("red", Some("editor"), "", None)?.unwrap()["prompt"], "local edit");
    assert_eq!(s.owner("blue", Some("codex"), "2025", None)?.unwrap()["name"], "fox");
    assert_eq!(s.owner("blue", Some("codex"), "2027", None)?.unwrap()["name"], "codex");
    assert_eq!(s.owner("blue", None, "", Some("gemini"))?.unwrap()["name"], "agy");
    assert_eq!(s.original_id(&s.owner("blue", Some("codex"), "2025", None)?.unwrap())?.as_ref(), Some(id));
    assert!(s.original_id(&s.owner("blue", Some("codex"), "2027", None)?.unwrap())?.is_none());
    assert!(s.owner("red", Some("gone"), "", Some("claude"))?.is_none());
    assert!(s.owner("red", None, "", Some("grok"))?.is_none());
    let s = Store::new(root);
    s.initialize()?;
    s.enable(1, false)?;
    assert!(s.list(None).is_err());
    assert!(s.owner("red", Some("editor"), "", None)?.is_some());
    s.initialize()?;
    assert_eq!(s.status()?, (2, false));
    s.enable(2, true)?;
    assert_eq!(put(&s, 3, Some(id), profile("pip", "claude"))?, *id);
    assert!(s.list(Some("red"))?.select(id)?.profile.agent.model.is_none());
    let other = put(&s, 4, None, profile("fox", "grok"))?;
    assert!(s.get(&other, Page::Soul)?.text.is_empty());
    let editor = put(&s, 5, None, profile("editor", "gemini"))?;
    assert!(s.get(&editor, Page::Soul)?.text.is_empty());
    assert!(s.enable(3, false).is_err());
    s.update(id, Page::Soul, 1, "new".into())?;
    assert!(s.update(id, Page::Soul, 1, "stale".into()).is_err());
    let s = Store::new(root);
    s.initialize()?;
    assert_eq!(s.list(None)?.select(id)?.profile.name, "pip");
    assert!(s.get(id, Page::Soul)?.text == "new");
    assert!(s.get(id, Page::BoardSoul("red"))?.text == "red only");
    for (path, v) in files {
        assert_eq!(fs::read(path)?, serde_json::to_vec(&v)?)
    }
    Ok(())
}
const PRESETS: &str = "huddle-presets.json";

#[test]
fn races_publish_once_and_reject_stale_changes() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let s = Store::new(tmp.path());
    save(&tmp.path().join(PRESETS), &json!([{"name":"codex","prompt":"custom"}]))?;
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    s.initialize().unwrap();
                    s.list(None).unwrap().bots
                })
            })
            .collect();
        for j in jobs {
            assert_eq!(j.join().unwrap(), s.list(None).unwrap().bots)
        }
    });
    let list = s.list(None)?;
    assert!(list.bots.is_empty());
    let id = &put(&s, 1, None, profile("pip", "codex"))?;
    for revision in 0..2 {
        std::thread::scope(|scope| {
            let jobs: Vec<_> = (0..4).map(|_| scope.spawn(|| s.update(id, Page::Soul, revision, token()?))).collect();
            assert_eq!(jobs.into_iter().filter_map(|j| j.join().unwrap().ok()).count(), 1);
        });
    }
    std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..4).map(|_| scope.spawn(|| put(&s, 2, Some(id), profile("foo", "codex")))).collect();
        assert_eq!(jobs.into_iter().filter_map(|j| j.join().unwrap().ok()).count(), 1);
    });
    Ok(())
}

#[test]
fn changed_sources_and_reused_alias_are_private() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let s = Store::new(root);
    save(&root.join(PRESETS), &json!([{"name":"fox","aiOf":"codex","provider":"codex"}]))?;
    let changed=s.stage(|step|{
        if step=="ready"{
            save(&root.join(PRESETS),&json!([{"name":"pip","aiOf":"codex","provider":"codex","renamedFrom":[{"name":"fox","at":"2026"}]},{"name":"fox","aiOf":"claude","provider":"claude"}]))?;
            fs::create_dir(root.join("huddle-notes"))?;
            fs::write(root.join("huddle-notes/fox.md"),"ambiguous")?;
        }
        Ok(())
    });
    assert!(changed.is_err());
    s.initialize()?;
    for b in s.list(None)?.bots {
        assert!(s.get(&b.id, Page::Soul)?.text.is_empty())
    }
    assert!(s.path().join("backup/huddle-notes/fox.md").exists());
    Ok(())
}

#[test]
fn assignment_uses_ids_even_after_rename() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let s = Store::new(tmp.path());
    s.initialize()?;
    let id = put(&s, 1, None, profile("pip", "claude"))?;
    assert_eq!(s.list(None)?.default, Some(id.clone()));
    put(&s, 2, Some(&id), profile("fox", "codex"))?;
    put(&s, 3, None, profile("pip", "claude"))?;
    assert_eq!(s.list(Some("red"))?.select(&id)?.profile.name, "fox");
    Ok(())
}

#[test]
fn scoped_pages_and_selective_undo() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path());
    store.initialize()?;
    let id = put(&store, 1, None, profile("pip", "codex"))?;
    let red = Page::BoardSoul("red");
    store.update(&id, red, 0, "red only".into())?;
    store.update(&id, Page::Soul, 0, "mint tea".into())?;
    store.update(&id, red, 1, "red only\none".into())?;
    store.update(&id, red, 2, "red only\none\ntwo".into())?;
    assert_eq!(store.undo(&id, red, 3, 2)?.text, "red only\ntwo");
    assert_eq!(
        store.page_history(&id, red, None)?["changes"][1]["text"],
        "red only\none\ntwo"
    );
    assert!(store.undo(&id, red, 3, 2).is_err());
    let dir = ckanban_core::DataDir::new(tmp.path());
    let blue = super::super::memory::for_run(&dir, "blue", "codex", Some(&id), true);
    assert!(blue.contains("mint tea") && !blue.contains("red only"));
    assert!(super::super::memory::for_run(&dir, "red", "codex", Some(&id), true).contains("red only"));
    assert!(store.page_history(&id, red, Some("../blue")).is_err());
    Ok(())
}

#[test]
fn personal_unattended_respects_imported_replies_only() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path());
    store.initialize()?;
    let id = put(&store, 1, None, profile("pip", "codex"))?;
    store.update(
        &id,
        Page::Soul,
        0,
        "My preference\n- Ask me <!-- by you, for runs with you -->".into(),
    )?;
    let dir = ckanban_core::DataDir::new(tmp.path());
    let unattended = super::super::memory::for_run(&dir, "red", "codex", Some(&id), false);
    assert!(unattended.contains("My preference"));
    assert!(!unattended.contains("Ask me"));
    assert!(super::super::memory::for_run(&dir, "red", "codex", Some(&id), true).contains("Ask me"));
    Ok(())
}

#[test]
fn profile_alone_does_not_create_teammates() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let s = Store::new(tmp.path());
    save(&tmp.path().join("profiles/red/profile.json"), &json!({"provider":"codex"}))?;
    s.initialize()?;
    assert!(s.list(None)?.bots.is_empty());
    Ok(())
}

struct ClaudeAndCodex;
impl super::super::ai::AiSource for ClaudeAndCodex {
    fn ais(&self) -> Vec<crate::provider::choice::AiInfo> {
        let mut all = crate::provider::choice::offline_ais();
        for a in &mut all {
            a.ready = matches!(a.id, "claude" | "codex");
        }
        all
    }
}

/// A board whose own default is on Codex still learns and gets its clean-up: Codex has a job that reads text from
/// outside only when somebody picks it, so the default for all boards does it.
#[test]
fn a_board_with_codex_as_its_default_keeps_its_small_jobs() -> io::Result<()> {
    use super::super::jobs::JobRun;
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    for b in ["red", "blue"] {
        save(&root.join(format!("profiles/{b}/profile.json")), &json!({"name":b,"slug":b,"path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z"}))?;
    }
    let s = Store::new(root);
    s.initialize()?;
    let claude = put(&s, 1, None, profile("pip", "claude"))?;
    let codex = put(&s, 2, None, profile("fox", "codex"))?;
    let team = super::super::store::Team::new(root);
    team.set_ais(std::sync::Arc::new(ClaudeAndCodex));
    let ok = |r: Result<(), super::super::store::Fail>| r.map_err(|e| io::Error::other(e.message));
    ok(team.save_defaults("red", "core", &claude, None, None))?;
    ok(team.save_defaults("red", "board", &codex, None, None))?;
    let seat = |b: &str| match team.job_run(Some(b), "small") {
        JobRun::On(s) => s.name,
        other => format!("{other:?}"),
    };
    assert_eq!((seat("red"), seat("blue")), (claude.clone(), claude.clone()));
    assert_eq!(team.job_handle(Some("red"), "small").as_deref(), Some("pip"));
    // Codex for all boards: nobody the board may pick by itself, never just the first other one.
    ok(team.save_defaults("red", "core", &codex, None, None))?;
    assert!(matches!(team.job_run(Some("red"), "small"), JobRun::Off(_)));
    Ok(())
}

/// Welcome is the user's pick: a first teammate on Claude or Codex gets both jobs under its permanent ID, one on Gemini
/// or Grok none, and a job saved before stays.
#[test]
fn the_first_teammate_gets_the_jobs_only_on_claude_or_codex() -> io::Result<()> {
    let jobs = |ai: &str, before: Value| -> io::Result<(String, Value)> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        save(&root.join("profiles/red/profile.json"), &json!({"name":"red","slug":"red","path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z"}))?;
        let file = root.join("teammates.json");
        if !before.is_null() {
            save(&file, &json!({ "jobs": before }))?;
        }
        Store::new(root).initialize()?;
        let team = super::super::store::Team::new(root);
        team.make_first("red", &json!({ "ai": ai, "name": "Pip" })).map_err(|e| io::Error::other(e.message))?;
        let id = Store::new(root).list(None)?.default.unwrap_or_default();
        let saved: Value = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
        // Welcoming twice changes nothing.
        assert_eq!(team.make_first("red", &json!({ "ai": "claude" })).err().map(|e| e.status), Some(409));
        assert_eq!(std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null), saved);
        Ok((id, saved["jobs"].clone()))
    };
    for ai in ["claude", "codex"] {
        let (id, saved) = jobs(ai, Value::Null)?;
        assert_eq!((id.len(), saved), (32, json!({ "alerts": id, "small": id })), "{ai}");
        let (id, saved) = jobs(ai, json!({ "small": "helper" }))?;
        assert_eq!(saved, json!({ "small": "helper", "alerts": id }), "{ai}");
    }
    for ai in ["gemini", "grok"] {
        assert_eq!(jobs(ai, Value::Null)?.1, Value::Null, "{ai}");
    }
    Ok(())
}

/// Data 0.23.0 saved (jobs under the teammate's name) keeps its jobs through the move to permanent IDs.
#[test]
fn jobs_saved_by_0_23_stay_with_their_teammate() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    save(&root.join("profiles/red/profile.json"), &json!({"name":"red","slug":"red","path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z","provider":"codex"}))?;
    let saved = json!({ "default": "pip", "jobs": { "alerts": "pip", "small": "pip" } });
    save(&root.join("teammates.json"), &saved)?;
    save(&root.join("teammates-moved.json"), &json!({ "at": "2026-11-01T00:00:00.000Z", "left": [] }))?;
    save(&root.join("huddle-presets.json"), &json!([{ "name": "pip", "label": "Pip", "prompt": "", "provider": "codex", "aiOf": "codex" }]))?;
    Store::new(root).initialize()?;
    let team = super::super::store::Team::new(root);
    team.set_ais(std::sync::Arc::new(ClaudeAndCodex));
    assert_eq!(team.make_first("red", &json!({ "ai": "codex" })).err().map(|e| e.status), Some(409));
    assert_eq!((team.job_handle(None, "alerts").as_deref(), team.job_handle(Some("red"), "small").as_deref()), (Some("pip"), Some("pip")));
    assert_eq!(read::<Value>(&root.join("teammates.json"))?, saved);
    Ok(())
}

/// The strip's rule, asked by the sign-in alert too.
#[test]
fn a_board_uses_claude_when_a_teammate_runs_on_it() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    save(&root.join("profiles/red/profile.json"), &json!({"name":"red","slug":"red","path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z"}))?;
    let s = Store::new(root);
    s.initialize()?;
    let team = super::super::store::Team::new(root);
    team.set_ais(std::sync::Arc::new(ClaudeAndCodex));
    assert!(!team.uses_claude("red"), "nobody welcomed yet");
    put(&s, 1, None, profile("fox", "codex"))?;
    assert!(!team.uses_claude("red"));
    let pip = put(&s, 2, None, profile("pip", "claude"))?;
    assert!(team.uses_claude("red"));
    // A hidden one still runs its schedules and keeps its jobs.
    team.hide_bot("red", &pip, true, 3).map_err(|e| io::Error::other(e.message))?;
    let who = team.who("red");
    assert_eq!((who.rows.len(), who.archive.len()), (1, 1));
    assert!(team.uses_claude("red"), "hidden");
    Ok(())
}

/// The board's folder check saves each old board's `profile.json` right at the start, while the setup copies them.
#[test]
fn setup_tries_again_while_boards_are_saved() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let file = |i: usize| root.join(format!("profiles/b{i}/profile.json"));
    for i in 0..20 {
        save(&file(i), &json!({"slug":format!("b{i}")}))?;
    }
    save(&root.join(PRESETS), &json!([{"name":"fox","aiOf":"claude","provider":"claude"}]))?;
    let (busy, wait) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let start = std::time::Instant::now();
            let mut n = 0;
            while start.elapsed() < std::time::Duration::from_millis(300) {
                for i in 0..20 {
                    save(&file(i), &json!({"slug":format!("b{i}"),"n":n})).unwrap();
                }
                n += 1;
                let _ = busy.send(());
            }
        });
        wait.recv().unwrap();
        Store::new(root).initialize()
    })?;
    let list = Store::new(root).list(Some("b0"))?;
    assert_eq!((list.upgraded, list.bots.len()), (true, 1));
    // The copy kept for the way back is the boards' last state.
    for i in 0..20 {
        assert_eq!(fs::read(Store::new(root).path().join(format!("backup/profiles/b{i}/profile.json")))?, fs::read(file(i))?);
    }
    assert!(!fs::read_dir(root)?.any(|e| e.unwrap().file_name().to_string_lossy().starts_with(".bots-pending-")));
    Ok(())
}
