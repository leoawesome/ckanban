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
    // A redundant product name fails avatar validation. Creation still succeeds without rewriting the file.
    let avatars = root.join("avatars.json");
    let before = fs::read(&avatars)?;
    let id = put(&s, 1, None, profile("pip", "gemini"))?;
    assert_eq!(fs::read(&avatars)?, before);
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
                {"name":"editor","prompt":"global edit","gallery":"qa"},{"name":"codex","prompt":"role","gallery":"qa"}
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
            {"name":"editor","prompt":"local edit","gallery":"qa"}]),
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
    save(&tmp.path().join(PRESETS), &json!([{"name":"codex","prompt":"custom","gallery":"qa"}]))?;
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
    // What it keeps for the Chat page is a page of its own: no ticket and no snapshot has it.
    store.update(&id, Page::ChatPage, 0, "cakes go to Mia".into())?;
    assert_eq!(store.get(&id, Page::ChatPage)?.text, "cakes go to Mia");
    assert!(!super::super::memory::for_run(&dir, "red", "codex", Some(&id), true).contains("Mia"));
    assert!(!store.snapshot(&id, "red")?.context().contains("Mia"));
    assert_eq!(store.undo(&id, Page::ChatPage, 1, 1)?.text, "");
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

// ---- the first start on an older version's folder: the person's own teammates come along ----

fn mate(name: &str, more: Value) -> Value {
    let mut row = json!({"name":name,"prompt":format!("I am {name}."),"provider":"claude","model":null,"effort":null,"providerPicked":true,"gallery":null,"mode":"tagged","workspace":"shared","lead":false,"canEdit":false,"addedBy":null,"addedAt":null});
    row.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    row
}
fn momo() -> Value {
    mate("momo", json!({"label":"Momo","aiOf":"claude","prompt":presets::AI_PROMPT}))
}
fn red_and_blue(root: &Path, red: Value, blue: Value) -> io::Result<()> {
    for (slug, more) in [("red", red), ("blue", blue)] {
        let mut p = json!({"name":slug,"slug":slug,"path":"/tmp/x","createdAt":"2026-11-01T00:00:00.000Z"});
        p.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        save(&root.join(format!("profiles/{slug}/profile.json")), &p)?;
    }
    Ok(())
}
fn board_team(root: &Path) -> super::super::store::Team {
    let team = super::super::store::Team::new(root);
    team.set_ais(std::sync::Arc::new(ClaudeAndCodex));
    team
}
fn by<'a>(r: &'a Roster, name: &str) -> &'a Bot {
    r.bots.iter().find(|b| b.profile.name == name).unwrap_or_else(|| panic!("no @{name} in {:?}", r.bots))
}
fn names(r: &Roster) -> Vec<&str> {
    let mut n: Vec<&str> = r.bots.iter().map(|b| b.profile.name.as_str()).collect();
    n.sort();
    n
}

#[test]
fn an_update_brings_the_person_s_own_teammates_and_leaves_roles() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({}), json!({}))?;
    save(&root.join("teammates.json"), &json!({"default":"momo"}))?;
    save(&root.join(PRESETS), &json!([
        momo(),
        mate("editor-eve", json!({"label":"Editor Eve","does":"Edits","model":"sonnet","effort":"high","renamedFrom":[{"name":"evie","at":"2026-11-20T00:00:00.000Z"}]})),
        mate("my-reviewer", json!({"gallery":"reviewer"})),
        mate("helper", json!({"addedBy":"squad"})),
        mate("twin", json!({"twinOf":"momo"})),
        mate("visionary", json!({})),
    ]))?;
    save(&root.join("profiles/red").join(PRESETS), &json!([mate("checker", json!({"provider":"codex","canEdit":true}))]))?;
    let s = Store::new(root);
    s.initialize()?;
    let all = s.list(None)?;
    assert_eq!(names(&all), ["checker", "editor-eve", "momo"]);
    let eve = by(&all, "editor-eve");
    assert_eq!(eve.profile, Profile { name: "editor-eve".into(), label: "Editor Eve".into(), does: "Edits".into(), agent: Agent { provider: "claude".into(), model: Some("sonnet".into()), effort: Some("high".into()) } });
    assert_eq!(s.get(&eve.id, Page::Soul)?.text, "I am editor-eve.");
    let checker = by(&all, "checker");
    assert_eq!((checker.profile.agent.provider.as_str(), checker.profile.label.as_str()), ("codex", "Checker"));
    assert_eq!(s.get(&checker.id, Page::Soul)?.text, "I am checker.");
    assert_eq!(s.get(&by(&all, "momo").id, Page::Soul)?.revision, 0, "the built-in words are no instructions");
    // All of them are still roles for meetings.
    let roles: Vec<String> = s.roles("red")?.into_iter().map(|r| r.name).collect();
    for n in ["editor-eve", "my-reviewer", "helper", "twin", "visionary", "checker"] {
        assert!(roles.iter().any(|r| r == n), "{n}");
    }
    // Old work finds them by the board and the name it was saved with, also a name from before a rename.
    let team = board_team(root);
    let desk = |b: &str, t: Value| team.who(b).at_desk(t.as_object().unwrap(), None).map(|s| s.name).unwrap();
    assert_eq!(desk("red", json!({"teammate":"editor-eve"})), eve.id);
    assert_eq!(desk("blue", json!({"teammate":"evie","teammateAt":"2026-11-10T00:00:00.000Z"})), eve.id);
    assert_eq!(desk("red", json!({"teammate":"checker"})), checker.id);
    assert_eq!(desk("red", json!({"teammate":"visionary"})), "visionary", "a role's old tickets stay with the role");
    // Another board never had a @checker.
    assert!(team.who("blue").at_desk(json!({"teammate":"checker"}).as_object().unwrap(), None).unwrap().row.is_none());
    Ok(())
}

#[test]
fn one_name_on_two_boards_makes_two_teammates_that_never_mix() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({"defaultTeammate":"checker"}), json!({"defaultTeammate":"checker"}))?;
    save(&root.join("teammates.json"), &json!({"default":"momo"}))?;
    let long = "a-name-of-24-letters-abc";
    save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({"prompt":"Everywhere."}))]))?;
    save(&root.join("profiles/blue").join(PRESETS), &json!([mate("checker", json!({"prompt":"Blue only.","provider":"codex"})), mate(long, json!({"prompt":"Blue long."}))]))?;
    save(&root.join("profiles/red").join(PRESETS), &json!([mate("checker", json!({"prompt":"Red only."})), mate(long, json!({"prompt":"Red long."})), mate("eve", json!({"prompt":"Red Eve."}))]))?;
    let s = Store::new(root);
    s.initialize()?;
    let all = s.list(None)?;
    // Boards in the order of their names: blue's comes first.
    assert_eq!(names(&all), ["a-name-of-24-letters-abc", "a-name-of-24-letters-red", "checker", "checker-red", "eve", "eve-red", "momo"]);
    let team = board_team(root);
    for (board, old, words) in [("blue", "checker", "Blue only."), ("red", "checker", "Red only."), ("blue", long, "Blue long."), ("red", long, "Red long."), ("blue", "eve", "Everywhere."), ("red", "eve", "Red Eve.")] {
        let who = team.who(board);
        let seat = who.at_desk(json!({"teammate":old}).as_object().unwrap(), None).unwrap();
        assert_eq!(s.get(&seat.name, Page::Soul)?.text, words, "{board} {old}");
    }
    assert_eq!(s.list(Some("blue"))?.default.as_ref(), Some(&by(&all, "checker").id));
    assert_eq!(s.list(Some("red"))?.default.as_ref(), Some(&by(&all, "checker-red").id));
    assert_eq!(by(&all, "checker-red").profile.label, "Checker (red)");
    Ok(())
}

#[test]
fn defaults_and_jobs_follow_to_the_new_ids() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let jobs = json!({"build":{"teammate":"gardener"},"review":{"teammate":"momo"},"test":{"teammate":"visionary"}});
    red_and_blue(root, json!({"defaultTeammate":"gardener","taskModels":jobs}), json!({}))?;
    save(&root.join("teammates.json"), &json!({"default":"eve","jobs":{"alerts":"eve","small":"momo"}}))?;
    save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({})), mate("visionary", json!({}))]))?;
    save(&root.join("profiles/red").join(PRESETS), &json!([mate("gardener", json!({}))]))?;
    let before = fs::read(root.join("profiles/red/profile.json"))?;
    let s = Store::new(root);
    s.initialize()?;
    let all = s.list(None)?;
    let id = |n: &str| by(&all, n).id.clone();
    assert_eq!(all.default, Some(id("eve")));
    assert_eq!(s.list(Some("blue"))?.default, Some(id("eve")));
    assert_eq!(s.list(Some("red"))?.default, Some(id("gardener")));
    let team = board_team(root);
    let (red, blue) = (team.who("red"), team.who("blue"));
    assert_eq!((red.starter(), blue.starter()), (Some(id("gardener").as_str()), Some(id("eve").as_str())));
    let job = |j: &str| team.job_of(None, j).map(|r| r["name"].clone());
    assert_eq!((job("alerts"), job("small")), (Some(json!(id("eve"))), Some(json!(id("momo")))));
    // "Who does tasks" keeps the names it was saved with: they mean the same teammates.
    let saved = |n: &str| red.saved_choice(n).map(|r| r["name"].clone());
    assert_eq!((saved("gardener"), saved("momo"), saved("visionary")), (Some(json!(id("gardener"))), Some(json!(id("momo"))), None));
    // The page gets the same answer with the board's teammates.
    let list = team.people("red").map_err(|e| io::Error::other(e.message))?;
    let now = |n: &str| list["legacyOwners"].as_array().unwrap().iter().find(|r| r["name"] == n).map(|r| r["now"].clone());
    assert_eq!((now("gardener"), now("momo"), now("visionary")), (Some(json!(id("gardener"))), Some(json!(id("momo"))), Some(Value::Null)));
    assert!(list["teammates"].as_array().unwrap().iter().any(|r| r["name"] == json!(id("gardener"))), "one of those the page can pick");
    // An older version of the board still finds its own words.
    assert_eq!(fs::read(root.join("profiles/red/profile.json"))?, before);
    Ok(())
}

#[test]
fn a_default_that_was_a_role_or_is_gone_follows_all_boards() -> io::Result<()> {
    for (shared, red, want_shared, want_red) in [
        ("eve", "visionary", "eve", "eve"),
        ("eve", "deleted", "eve", "eve"),
        ("visionary", "gardener", "momo", "gardener"),
        ("visionary", "visionary", "momo", "momo"),
    ] {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        red_and_blue(root, json!({"defaultTeammate":red}), json!({}))?;
        save(&root.join("teammates.json"), &json!({"default":shared}))?;
        save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({})), mate("gardener", json!({})), mate("visionary", json!({}))]))?;
        Store::new(root).initialize()?;
        let team = board_team(root);
        let start = |b: &str| {
            let w = team.who(b);
            w.starter().and_then(|id| w.choice(id)).map(|r| r["handle"].as_str().unwrap().to_string())
        };
        assert_eq!((start("blue").as_deref(), start("red").as_deref()), (Some(want_shared), Some(want_red)), "{shared} {red}");
    }
    Ok(())
}

#[test]
fn bad_rows_are_skipped_and_a_row_without_an_ai_gets_the_default_one_s() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({"defaultTeammate":"dex"}), json!({}))?;
    save(&root.join("teammates.json"), &json!({"default":"momo"}))?;
    let no_ai = |n: &str, model: Value| mate(n, json!({"provider":null,"model":model,"effort":"high"}));
    save(&root.join(PRESETS), &json!([
        "text", 7, null, {"prompt":"No name."}, mate("Not A Handle!", json!({})), mate("all", json!({})),
        momo(), mate("empty", json!({"prompt":"  "})), mate("twice", json!({"prompt":"First."})), mate("twice", json!({"prompt":"Second."})),
        mate("odd", json!({"label":7,"does":["x"],"model":{"a":1},"effort":3})),
        mate("dex", json!({"provider":"codex"})),
        no_ai("plain", Value::Null),
    ]))?;
    save(&root.join("profiles/red").join(PRESETS), &json!([no_ai("follows", json!("gpt-6.1-sol")), no_ai("sonny", json!("sonnet")), mate("future", json!({"provider":"another-ai"}))]))?;
    let s = Store::new(root);
    s.initialize()?;
    let all = s.list(None)?;
    assert_eq!(names(&all), ["dex", "follows", "future", "momo", "odd", "plain", "sonny", "twice"]);
    assert_eq!(s.get(&by(&all, "twice").id, Page::Soul)?.text, "First.");
    let agent = |n: &str| {
        let a = &by(&all, n).profile.agent;
        (a.provider.clone(), a.model.clone(), a.effort.clone())
    };
    let o = |s: &str| Some(s.to_string());
    assert_eq!(agent("plain"), ("claude".into(), None, o("high")));
    // red's default is on Codex. A Claude model says Claude.
    assert_eq!(agent("follows"), ("codex".into(), o("gpt-6.1-sol"), o("high")));
    assert_eq!(agent("sonny"), ("claude".into(), o("sonnet"), o("high")));
    assert_eq!(agent("future").0, "codex");
    assert_eq!((agent("odd"), by(&all, "odd").profile.label.as_str()), (("claude".into(), None, None), "Odd"));
    Ok(())
}

/// Every file under `dir` with its bytes.
fn bytes(dir: &Path) -> io::Result<std::collections::BTreeMap<PathBuf, Vec<u8>>> {
    let mut out = std::collections::BTreeMap::new();
    let mut todo = vec![dir.to_owned()];
    while let Some(d) = todo.pop() {
        for e in fs::read_dir(d)? {
            let p = e?.path();
            if p.is_dir() { todo.push(p) } else { out.insert(p.clone(), fs::read(p)?); }
        }
    }
    Ok(out)
}

#[test]
fn a_folder_that_has_its_teammates_never_changes() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({"defaultTeammate":"eve"}), json!({}))?;
    save(&root.join("teammates.json"), &json!({"default":"eve"}))?;
    save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({}))]))?;
    save(&root.join("profiles/red/tickets/t/ticket.md"), &json!("x"))?;
    // As the version before this one left it: only the AI's own teammate, no word about the others.
    let id = "ab".repeat(16);
    let active = root.join("bots-v1/active");
    fs::create_dir_all(active.join(&id))?;
    fs::write(active.join("index.json"), format!(r#"{{"routing":{{"hidden":[],"core":null,"boards":{{}}}},"version":1,"revision":1,"enabled":true,"upgraded":true,"bots":[{{"id":"{id}","profile":{{"name":"momo","label":"Momo","does":"","agent":{{"provider":"claude","model":null,"effort":null}}}},"generation":0,"origin":"claude"}}]}}"#))?;
    let scope = |rows: Value, settings: Value| json!({"rows":rows,"settings":settings,"overrides":{}});
    save(&active.join("backup/scope.json"), &scope(json!([momo(), mate("eve", json!({}))]), json!({"default":"eve"})))?;
    save(&active.join("backup/profiles/red/scope.json"), &scope(json!([]), json!({"defaultTeammate":"eve"})))?;
    let before = bytes(root)?;
    let s = Store::new(root);
    for _ in 0..2 {
        s.initialize()?;
    }
    let who = board_team(root).who("red");
    assert_eq!(s.list(Some("red"))?.bots.len(), 1);
    assert!(who.starter().is_none(), "a default that is gone is never replaced by itself");
    assert_eq!(who.at_desk(json!({"teammate":"eve"}).as_object().unwrap(), None).unwrap().name, "eve");
    assert_eq!(bytes(root)?, before);
    // A later change of the list writes no new field about the one that is there.
    s.enable(1, true)?;
    assert!(!fs::read_to_string(active.join("index.json"))?.contains("\"from\""));
    Ok(())
}

#[test]
fn a_folder_from_0_22_gets_the_teammate_of_the_ai_its_boards_ran_on() -> io::Result<()> {
    let old = |work: &str| -> io::Result<(tempfile::TempDir, Store)> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().to_owned();
        red_and_blue(&root, json!({"model":"opus","effort":"high"}), json!({"provider":"codex","codexModel":"gpt-6.1-sol"}))?;
        save(&root.join("profiles/green/profile.json"), &json!({"name":"green","slug":"green"}))?;
        if !work.is_empty() {
            save(&root.join("profiles/red").join(work), &json!("x"))?;
        }
        let s = Store::new(&root);
        s.initialize()?;
        Ok((tmp, s))
    };
    for work in ["tickets/t_1/ticket.md", "schedules/a.json", "jobs/a.json", "loops/a.json"] {
        let (tmp, s) = old(work)?;
        let all = s.list(None)?;
        assert_eq!(names(&all), ["claude", "codex"], "{work}");
        assert_eq!((by(&all, "claude").profile.label.as_str(), by(&all, "claude").origin.as_deref()), ("Claude", Some("claude")));
        let team = board_team(tmp.path());
        let start = |b: &str| {
            let w = team.who(b);
            let r = w.choice(w.starter().unwrap()).unwrap();
            json!([r["handle"], r["model"], r["effort"]])
        };
        assert_eq!((start("red"), start("blue"), start("green")), (json!(["claude", "opus", "high"]), json!(["codex", "gpt-6.1-sol", null]), json!(["claude", null, null])), "{work}");
        // Its old tickets, which name nobody, are at that desk too.
        assert_eq!(team.who("red").at_desk(&Obj::new(), None).unwrap().name, by(&all, "claude").id);
    }
    // Nothing was ever worked on: Welcome asks, as for a new board.
    for work in ["", "tickets/.trash/x", "schedules/note.txt"] {
        assert!(old(work)?.1.list(None)?.bots.is_empty(), "{work}");
    }
    Ok(())
}

#[test]
fn own_teammates_of_0_22_come_along_beside_the_ai_s() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({}), json!({}))?;
    // One has the name the AI's own would get.
    save(&root.join("profiles/red").join(PRESETS), &json!([mate("claude", json!({"provider":"codex","prompt":"Mine."})), mate("checker", json!({"provider":null}))]))?;
    save(&root.join("profiles/red/tickets/t_1/ticket.md"), &json!("x"))?;
    let s = Store::new(root);
    s.initialize()?;
    let all = s.list(None)?;
    assert_eq!(names(&all), ["checker", "claude", "claude-2"]);
    assert_eq!(s.get(&by(&all, "claude").id, Page::Soul)?.text, "Mine.");
    assert_eq!(all.default, Some(by(&all, "claude-2").id.clone()));
    assert_eq!(by(&all, "claude-2").origin.as_deref(), Some("claude"));
    Ok(())
}

#[test]
fn a_start_cut_off_anywhere_leaves_nothing_and_the_next_one_brings_everybody() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({"defaultTeammate":"gardener"}), json!({}))?;
    save(&root.join("teammates.json"), &json!({"default":"momo"}))?;
    save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({}))]))?;
    save(&root.join("profiles/red").join(PRESETS), &json!([mate("gardener", json!({}))]))?;
    let s = Store::new(root);
    for stop in ["red", "backed up", "seeded", "imported", "ready"] {
        assert!(s.stage(|step| if step == stop { Err(bad("cut off")) } else { Ok(()) }).is_err(), "{stop}");
        assert!(!root.join("bots-v1").exists(), "{stop}");
    }
    s.initialize()?;
    assert_eq!(names(&s.list(None)?), ["eve", "gardener", "momo"]);
    Ok(())
}

#[test]
fn a_board_s_own_version_of_the_default_stays_its_default() -> io::Result<()> {
    for settings in [json!({"default":"eve"}), json!({"default":"momo","coreAgent":"eve"})] {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        red_and_blue(root, json!({}), json!({}))?;
        save(&root.join("teammates.json"), &settings)?;
        save(&root.join(PRESETS), &json!([momo(), mate("eve", json!({"prompt":"Everywhere."}))]))?;
        save(&root.join("profiles/red").join(PRESETS), &json!([mate("eve", json!({"prompt":"Red Eve."}))]))?;
        let s = Store::new(root);
        s.initialize()?;
        let team = board_team(root);
        for (board, words) in [("red", "Red Eve."), ("blue", "Everywhere.")] {
            let who = team.who(board);
            assert_eq!(s.get(who.starter().unwrap(), Page::Soul)?.text, words, "{board}");
        }
    }
    Ok(())
}

#[test]
fn a_new_teammate_starts_with_its_instructions_and_they_can_be_changed_and_undone() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    red_and_blue(root, json!({}), json!({}))?;
    let s = Store::new(root);
    s.initialize()?;
    let team = board_team(root);
    let new = |name: &str, words: Value| team.create_teammate("red", &json!({"name":name,"provider":"claude","scope":"global","instructions":words}));
    let id = new("maple", json!("  End with the word maple.\n")).unwrap().1["name"].as_str().unwrap().to_string();
    assert_eq!(s.get(&id, Page::Soul)?, Document { revision: 1, text: "End with the word maple.".into() });
    let history = s.page_history(&id, Page::Soul, None)?;
    assert_eq!(history["changes"][0]["kind"], "edit");
    assert!(history["changes"][0]["at"].as_u64().unwrap() > 1_700_000_000_000, "{history}");
    // Someone who read an older text can't write over it.
    assert!(s.edit(&id, Page::Soul, 0, "Mine".into(), false).is_err());
    s.edit(&id, Page::Soul, 1, "Be brief.".into(), false)?;
    assert_eq!(s.undo(&id, Page::Soul, 2, 2)?.text, "End with the word maple.");
    let birch = new("birch", json!("Count twice.")).unwrap().1["name"].as_str().unwrap().to_string();
    assert_eq!(s.undo(&birch, Page::Soul, 1, 1)?.text, "");
    // Without any there is no page; a wrong kind or a text too long makes nobody.
    let oak = new("oak", json!(" ")).unwrap().1["name"].as_str().unwrap().to_string();
    assert_eq!(s.get(&oak, Page::Soul)?.revision, 0);
    let before = s.list(None)?;
    assert!(new("elm", json!(3)).is_err() && new("elm", json!("x".repeat(64001))).is_err());
    assert_eq!(names(&s.list(None)?), names(&before));
    // A profile edit never touches them.
    assert!(team.save_bot("red", Some(&id), &json!({"scope":"global","instructions":"Mine"}), false, None).is_err());
    Ok(())
}

#[test]
fn creation_saves_distinct_faces_and_edits_keep_them() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let s = Store::new(root);
    s.initialize()?;
    let path = root.join("avatars.json");
    save(&path, &json!({"you":{"animal":"monkey","tile":"mint"}}))?;
    let id = put(&s, 1, None, profile("developer", "claude"))?;
    let mut p = profile("robin", "claude");
    p.does = "Sales and support".into();
    let other = put(&s, 2, None, p)?;
    let unknown = put(&s, 3, None, profile("sunny", "claude"))?;
    let faces = read::<Value>(&path)?;
    assert_eq!(faces[&id]["animal"], "monkey");
    assert_ne!(faces[&id]["tile"], "mint");
    assert_eq!(faces[&other], json!({"animal":"cockatoo","tile":"violet"}));
    assert!(!matches!(faces[&unknown]["animal"].as_str(), None | Some("monkey" | "cockatoo")));
    put(&s, 4, Some(&id), profile("architect", "claude"))?;
    assert_eq!(read::<Value>(&path)?, faces);
    Ok(())
}

#[test]
fn creation_survives_unavailable_faces() -> io::Result<()> {
    let full: serde_json::Map<_,_> = (0..500).map(|i| (format!("mate{i}"), json!({"animal":"owl","tile":"mint"}))).collect();
    for data in ["{".to_owned(), json!(full).to_string()] {
        let tmp = tempfile::tempdir()?;
        let s = Store::new(tmp.path());
        s.initialize()?;
        let path = tmp.path().join("avatars.json");
        fs::write(&path, &data)?;
        put(&s, 1, None, profile("developer", "claude"))?;
        let (_, saved) = s.put_configured(2, None, profile("sales", "claude"), &[], None, Some(&json!({"animal":"elephant","tile":"coral"})))?;
        assert!(!saved);
        assert_eq!(s.list(None)?.bots.len(), 2);
        assert_eq!(fs::read_to_string(path)?, data);
    }
    Ok(())
}

#[test]
fn creation_role_labels_win() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let s = Store::new(tmp.path());
    s.initialize()?;
    for (i,(name,animal)) in [("UIUX","rabbit"),("UI","rabbit"),("Test","cat"),("Sales","cockatoo")].into_iter().enumerate() {
        let mut p = profile(&name.to_lowercase(), "claude");
        p.label = name.into();
        p.does = "Plans and draws screen designs only".into();
        let id = put(&s, i as u64+1, None, p)?;
        assert_eq!(read::<Value>(&tmp.path().join("avatars.json"))?[&id]["animal"], animal);
    }
    Ok(())
}

#[test]
fn creation_matches_gallery_after_collisions() -> io::Result<()> {
    let tmp = tempfile::tempdir()?;
    let s = Store::new(tmp.path());
    s.initialize()?;
    put(&s, 1, None, profile("orchard", "claude"))?;
    put(&s, 2, None, profile("developer", "claude"))?;
    let preview = s.face_previews()?;
    assert_ne!(preview["unknown"]["animal"], "frog");
    assert_ne!(preview["monkey"]["tile"], "mint");
    let other = put(&s, 3, None, profile("sunny", "claude"))?;
    let second = put(&s, 4, None, profile("developer-2", "claude"))?;
    let faces = read::<Value>(&tmp.path().join("avatars.json"))?;
    assert_eq!(faces[&other], preview["unknown"]);
    assert_eq!(faces[&second], preview["monkey"]);
    Ok(())
}
