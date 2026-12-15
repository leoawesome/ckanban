use super::*;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

fn temp() -> PathBuf {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).unwrap();
    let d = std::env::temp_dir().join(format!("ck-install-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A source folder `<d>/src` with a good look in it.
fn source(d: &Path) -> PathBuf {
    let s = d.join("src");
    std::fs::create_dir_all(&s).unwrap();
    std::fs::write(s.join(MANIFEST), r#"{"name":"Pixel","description":"desks","kit":1}"#).unwrap();
    std::fs::write(s.join(PAGE), "<p>hi</p>").unwrap();
    s
}

fn install(root: &Path, from: &Path, id: &str, replace: bool) -> Result<Installed, Problem> {
    read_source(from).and_then(|f| put(root, id, &f, replace))
}

fn err_of(r: Result<Installed, Problem>) -> String {
    r.err().expect("refused").text
}

/// Nothing but the guide-free looks folder's own hidden entries: no look and no leftover temp folder.
fn looks_in(root: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(folder(root)).map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
    v.sort();
    v
}

#[test]
fn the_guide_gives_the_kit_and_its_changes() {
    assert!(kit() >= 1);
    let n = whats_new();
    assert_eq!(n.first().map(|x| x.0), Some(1));
    assert!(n[0].1.starts_with("(December 2026): the first kit."), "{}", n[0].1);
    assert!(!n[0].1.contains("**") && !n[0].1.contains('`'));
    let g = "x\n## What's new for looks\n\n- **Kit 1** first\n  more\n- **Kit 2** (Jan): `steps` timing\n\n## Next\n- **Kit 9** no";
    assert_eq!(parse_whats_new(g), vec![(1, "first more".to_string()), (2, "(Jan): steps timing".to_string())]);
}

#[test]
fn installs_a_good_look_and_lists_it() {
    let d = temp();
    let from = source(&d);
    let done = install(&d, &from, "pixel", false).unwrap();
    assert_eq!(done, Installed { id: "pixel".into(), name: "Pixel".into(), kit: 1, replaced: false });
    assert_eq!(std::fs::read_to_string(folder(&d).join("pixel").join(PAGE)).unwrap(), "<p>hi</p>");
    assert_eq!(super::super::list(&d)["looks"][0]["ok"], true);
    assert_eq!(looks_in(&d), vec!["pixel"]);
}

#[test]
fn refuses_bad_names_and_writes_nothing() {
    let d = temp();
    let from = source(&d);
    for id in ["", "..", ".", "../x", "a/b", "/etc", "Pixel", "-x", ".hidden", "a b", "x%2f", "é", &"x".repeat(49), "GUIDE.md"] {
        let e = err_of(install(&d, &from, id, true));
        assert!(e.contains("can't be a look's name"), "{id}: {e}");
    }
    assert!(looks_in(&d).is_empty(), "{:?}", looks_in(&d));
    assert!(!d.join("x").exists() && !d.join("etc").exists());
}

#[test]
fn refuses_a_source_that_is_a_link_or_missing() {
    let d = temp();
    let real = source(&d);
    let link = d.join("link");
    symlink(&real, &link).unwrap();
    assert!(err_of(install(&d, &link, "pixel", false)).contains("is a link"));
    assert!(err_of(install(&d, &d.join("nope"), "pixel", false)).contains("no folder"));
    std::fs::write(d.join("file"), "x").unwrap();
    assert!(err_of(install(&d, &d.join("file"), "pixel", false)).contains("isn't a folder"));
    assert!(looks_in(&d).is_empty());
}

#[test]
fn refuses_other_files_folders_and_links_in_the_source() {
    let d = temp();
    let from = source(&d);
    std::fs::write(from.join("notes.md"), "x").unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("\"notes.md\""));
    std::fs::remove_file(from.join("notes.md")).unwrap();
    std::fs::create_dir(from.join("img")).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("\"img\""));
    std::fs::remove_dir(from.join("img")).unwrap();
    symlink("/etc/passwd", from.join("x.png")).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("\"x.png\""));
    std::fs::remove_file(from.join("x.png")).unwrap();
    // A Finder .DS_Store is skipped.
    std::fs::write(from.join(".DS_Store"), "x").unwrap();
    assert!(install(&d, &from, "pixel", false).is_ok());
    assert!(!folder(&d).join("pixel").join(".DS_Store").exists());
}

#[test]
fn refuses_linked_hard_linked_or_odd_files() {
    let d = temp();
    let from = source(&d);
    std::fs::remove_file(from.join(PAGE)).unwrap();
    std::fs::write(d.join("secret.html"), "secret").unwrap();
    symlink(d.join("secret.html"), from.join(PAGE)).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("is a link"));
    std::fs::remove_file(from.join(PAGE)).unwrap();
    std::fs::hard_link(d.join("secret.html"), from.join(PAGE)).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("hard link"));
    std::fs::remove_file(from.join(PAGE)).unwrap();
    std::fs::create_dir(from.join(PAGE)).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("isn't a regular file"));
    std::fs::remove_dir(from.join(PAGE)).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("No index.html"));
    assert!(looks_in(&d).is_empty());
}

#[test]
fn refuses_big_bad_or_newer_looks() {
    let d = temp();
    let from = source(&d);
    std::fs::write(from.join(PAGE), vec![b'a'; MAX_PAGE as usize + 1]).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("too big"));
    std::fs::write(from.join(PAGE), [0xff, 0xfe, 0x00]).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("UTF-8"));
    std::fs::write(from.join(PAGE), "  \n").unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("empty"));
    std::fs::write(from.join(PAGE), "<p>ok</p>").unwrap();
    std::fs::write(from.join(MANIFEST), vec![b' '; MAX_MANIFEST as usize + 1]).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("too big"));
    std::fs::write(from.join(MANIFEST), "{nope").unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("isn't valid JSON"));
    std::fs::write(from.join(MANIFEST), r#"{"name":"x"}"#).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("needs \"kit\""));
    std::fs::write(from.join(MANIFEST), format!(r#"{{"name":"x","kit":{}}}"#, kit() + 1)).unwrap();
    assert!(err_of(install(&d, &from, "pixel", false)).contains("this board has kit"));
    assert!(looks_in(&d).is_empty());
}

#[test]
fn replaces_only_on_purpose_and_keeps_three_old_copies() {
    let d = temp();
    let from = source(&d);
    install(&d, &from, "pixel", false).unwrap();
    let e = install(&d, &from, "pixel", false).err().unwrap();
    assert_eq!(e.status, StatusCode::CONFLICT);
    for n in 0..5 {
        std::fs::write(from.join(PAGE), format!("<p>v{n}</p>")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        assert!(install(&d, &from, "pixel", true).unwrap().replaced);
    }
    assert_eq!(std::fs::read_to_string(folder(&d).join("pixel").join(PAGE)).unwrap(), "<p>v4</p>");
    let old: Vec<_> = std::fs::read_dir(folder(&d).join(OLD)).unwrap().flatten().collect();
    assert_eq!(old.len(), KEEP_OLD);
    assert_eq!(looks_in(&d), vec![".old", "pixel"]);
    // Hidden folders aren't looks.
    assert_eq!(super::super::list(&d)["looks"].as_array().unwrap().len(), 1);
}

#[test]
fn a_link_at_the_look_name_is_moved_away_not_written_through() {
    let d = temp();
    let from = source(&d);
    let outside = d.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(folder(&d)).unwrap();
    symlink(&outside, folder(&d).join("pixel")).unwrap();
    assert_eq!(install(&d, &from, "pixel", false).err().unwrap().status, StatusCode::CONFLICT);
    install(&d, &from, "pixel", true).unwrap();
    assert!(std::fs::read_dir(&outside).unwrap().next().is_none(), "nothing written outside");
    assert!(std::fs::symlink_metadata(folder(&d).join("pixel")).unwrap().is_dir());
    // A `.old` link is refused too, and the new look isn't left half done.
    let d2 = temp();
    let from2 = source(&d2);
    install(&d2, &from2, "pixel", false).unwrap();
    symlink(&outside, folder(&d2).join(OLD)).unwrap();
    assert!(install(&d2, &from2, "pixel", true).is_err());
    assert!(std::fs::read_dir(&outside).unwrap().next().is_none());
    assert_eq!(looks_in(&d2), vec![".old", "pixel"]);
}

#[test]
fn the_page_copy_route_checks_the_same() {
    let d = temp();
    let ok = json!({ "id": "office-copy", "name": "Office copy", "description": "mine", "kit": 1, "html": "<p>x</p>" });
    let done = add_from_page(&d, ok.to_string().as_bytes()).unwrap();
    assert_eq!(done.id, "office-copy");
    assert_eq!(add_from_page(&d, ok.to_string().as_bytes()).err().unwrap().status, StatusCode::CONFLICT);
    for bad in [json!({ "id": "../x", "name": "x", "kit": 1, "html": "x" }), json!({ "id": "y", "name": "x", "html": "x" }), json!({ "id": "z", "kit": 1 })] {
        assert!(add_from_page(&d, bad.to_string().as_bytes()).is_err(), "{bad}");
    }
    assert!(add_from_page(&d, b"nope").is_err());
    assert_eq!(looks_in(&d), vec!["office-copy"]);
    assert!(!d.join("x").exists());
}

#[test]
fn caps_the_number_of_looks() {
    let d = temp();
    let from = source(&d);
    for n in 0..MAX_LOOKS {
        std::fs::create_dir_all(folder(&d).join(format!("l{n}"))).unwrap();
    }
    assert!(err_of(install(&d, &from, "one-more", false)).contains("already holds"));
}

#[test]
fn delete_moves_a_look_to_old_and_restore_puts_it_back() {
    let d = temp();
    install(&d, &source(&d), "pixel", false).unwrap();
    let v = remove(&d, "pixel").unwrap();
    assert_eq!(v["id"], "pixel");
    let kept = v["kept"].as_str().unwrap().to_string();
    assert!(kept.starts_with(".old/pixel-"), "{kept}");
    assert_eq!(looks_in(&d), vec![".old"]);
    assert_eq!(std::fs::read_to_string(folder(&d).join(&kept).join(PAGE)).unwrap(), "<p>hi</p>");
    assert_eq!(super::super::list(&d)["looks"].as_array().unwrap().len(), 0);
    // Deleting again: there is nothing left to delete.
    assert_eq!(remove(&d, "pixel").unwrap_err().status, StatusCode::NOT_FOUND);
    // Undo puts the newest kept copy back.
    assert_eq!(restore(&d, "pixel").unwrap()["id"], "pixel");
    assert_eq!(std::fs::read_to_string(folder(&d).join("pixel").join(PAGE)).unwrap(), "<p>hi</p>");
    assert_eq!(looks_in(&d), vec![".old", "pixel"]);
    // Nothing kept any more: restore says so; a look of that name there again is never overwritten.
    remove(&d, "pixel").unwrap();
    install(&d, &source(&d), "pixel", false).unwrap();
    assert_eq!(restore(&d, "pixel").unwrap_err().status, StatusCode::CONFLICT);
    remove(&d, "pixel").unwrap();
    restore(&d, "pixel").unwrap();
    assert_eq!(restore(&d, "pixel").unwrap_err().status, StatusCode::CONFLICT);
    assert_eq!(restore(&d, "nothere").unwrap_err().status, StatusCode::NOT_FOUND);
}

#[test]
fn delete_keeps_the_newest_three_copies() {
    let d = temp();
    for _ in 0..5 {
        install(&d, &source(&d), "pixel", false).unwrap();
        remove(&d, "pixel").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
    }
    let old: Vec<_> = std::fs::read_dir(folder(&d).join(OLD)).unwrap().flatten().collect();
    assert_eq!(old.len(), 3);
}

#[test]
fn delete_refuses_anything_but_a_look_folder_in_the_looks_folder() {
    let d = temp();
    install(&d, &source(&d), "pixel", false).unwrap();
    std::fs::write(folder(&d).join("GUIDE.md"), "guide").unwrap();
    std::fs::write(folder(&d).join("notes"), "a file with a look's name").unwrap();
    let outside = d.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("keep"), "x").unwrap();
    for id in ["", ".", "..", ".old", "GUIDE.md", "../outside", "pixel/index.html", "a/b", "Pixel", "office", "board", "nothere", "notes", ".new-x"] {
        assert_eq!(remove(&d, id).unwrap_err().status, StatusCode::NOT_FOUND, "{id}");
    }
    assert!(folder(&d).join("pixel").join(PAGE).exists());
    assert!(folder(&d).join("GUIDE.md").exists() && folder(&d).join("notes").exists());
    // A link with a look's name is moved aside itself; what it points at stays.
    symlink(&outside, folder(&d).join("linked")).unwrap();
    remove(&d, "linked").unwrap();
    assert!(outside.join("keep").exists());
    assert!(!folder(&d).join("linked").exists());
    // A `.old` that is a link is refused: nothing is moved through it.
    let d2 = temp();
    install(&d2, &source(&d2), "pixel", false).unwrap();
    symlink(&outside, folder(&d2).join(OLD)).unwrap();
    assert_eq!(remove(&d2, "pixel").unwrap_err().status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(folder(&d2).join("pixel").join(PAGE).exists());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 1);
}
