use super::*;
use std::os::unix::fs::symlink;

fn temp() -> PathBuf {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).unwrap();
    let d = std::env::temp_dir().join(format!("ck-looks-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>()));
    std::fs::create_dir_all(folder(&d)).unwrap();
    d
}

fn put(root: &Path, id: &str, manifest: &str, html: &str) {
    let d = folder(root).join(id);
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join(MANIFEST), manifest).unwrap();
    std::fs::write(d.join(PAGE), html).unwrap();
}

#[test]
fn ids_are_plain_folder_names() {
    for ok in ["pixel", "a", "0ffice", "my-look_2", &"x".repeat(48)] {
        assert!(valid_id(ok), "{ok}");
    }
    for bad in ["", ".", "..", "-x", "_x", "Pixel", "a/b", "a.b", "a%2fb", "a b", &"x".repeat(49), "é"] {
        assert!(!valid_id(bad), "{bad}");
    }
}

#[test]
fn routes_take_only_get_and_plain_ids() {
    assert_eq!(route_of(&Method::GET, "/api/looks"), Some(Route::List));
    assert_eq!(route_of(&Method::GET, "/api/looks/"), Some(Route::List));
    assert_eq!(route_of(&Method::GET, "/api/looks/pixel"), Some(Route::One("pixel".into())));
    assert_eq!(route_of(&Method::GET, "/api/looks/pixel/"), Some(Route::One("pixel".into())));
    for p in ["/api/looks/..", "/api/looks/%2e%2e", "/api/looks/a/index.html", "/api/looks/../tickets", "/api/looks/a%2fb", "/api/looks//etc"] {
        assert_eq!(route_of(&Method::GET, p), Some(Route::NotFound), "{p}");
    }
    assert_eq!(route_of(&Method::POST, "/api/looks"), Some(Route::Add));
    assert_eq!(route_of(&Method::POST, "/api/looks/pixel"), Some(Route::NotFound));
    assert_eq!(route_of(&Method::PUT, "/api/looks"), Some(Route::NotFound));
    // Delete and its Undo: plain ids only (the server lets only the user reach them).
    assert_eq!(route_of(&Method::DELETE, "/api/looks/pixel"), Some(Route::Delete("pixel".into())));
    assert_eq!(route_of(&Method::DELETE, "/api/looks/pixel/"), Some(Route::Delete("pixel".into())));
    assert_eq!(route_of(&Method::POST, "/api/looks/pixel/restore"), Some(Route::Restore("pixel".into())));
    for p in ["/api/looks", "/api/looks/", "/api/looks/..", "/api/looks/.old", "/api/looks/GUIDE.md", "/api/looks/%2e%2e", "/api/looks/a%2fb", "/api/looks/a/index.html", "/api/looks//etc"] {
        assert_eq!(route_of(&Method::DELETE, p), Some(Route::NotFound), "{p}");
    }
    for p in ["/api/looks/restore", "/api/looks//restore", "/api/looks/../restore", "/api/looks/.old/restore", "/api/looks/a/b/restore", "/api/looks/pixel/restore/"] {
        assert_eq!(route_of(&Method::POST, p), Some(Route::NotFound), "{p}");
    }
    assert_eq!(answer(&std::env::temp_dir(), Route::Delete("pixel".into())).status(), StatusCode::NOT_FOUND);
    assert_eq!(route_of(&Method::GET, "/api/looksy"), None);
    assert_eq!(route_of(&Method::GET, "/api/tickets"), None);
}

#[test]
fn reads_a_good_look_and_cleans_its_manifest() {
    let root = temp();
    put(&root, "pixel", r#"{"name":"  Pixel\noffice  ","description":"One desk per feature","kit":1,"extra":true}"#, "<p>hi</p>");
    let v = read_look(&folder(&root), "pixel", true).unwrap();
    assert_eq!(v, json!({ "id": "pixel", "name": "Pixel office", "description": "One desk per feature", "kit": 1, "html": "<p>hi</p>" }));
    let l = list(&root);
    assert_eq!(l["looks"][0], json!({ "id": "pixel", "name": "Pixel office", "description": "One desk per feature", "kit": 1, "ok": true, "problem": null }));
    assert_eq!(l["more"], 0);
}

#[test]
fn a_newer_kit_is_listed_as_it_is() {
    let root = temp();
    put(&root, "future", r#"{"name":"Future","kit":7}"#, "x");
    assert_eq!(list(&root)["looks"][0]["kit"], 7);
}

#[test]
fn links_out_of_the_folder_are_refused() {
    let root = temp();
    let outside = root.join("secret");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("index.html"), "SECRET").unwrap();
    std::fs::write(outside.join("look.json"), r#"{"kit":1}"#).unwrap();
    // The look's folder is a link.
    symlink(&outside, folder(&root).join("linked")).unwrap();
    let e = read_look(&folder(&root), "linked", true).unwrap_err();
    assert_eq!(e.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(e.text.contains("link"), "{}", e.text);
    // Its page is a link to a file elsewhere.
    put(&root, "filelink", r#"{"kit":1}"#, "x");
    let page = folder(&root).join("filelink").join(PAGE);
    std::fs::remove_file(&page).unwrap();
    symlink(outside.join("index.html"), &page).unwrap();
    let e = read_look(&folder(&root), "filelink", true).unwrap_err();
    assert!(e.text.contains("index.html is a link"), "{}", e.text);
    // Its manifest is a link.
    put(&root, "maniflink", r#"{"kit":1}"#, "x");
    let m = folder(&root).join("maniflink").join(MANIFEST);
    std::fs::remove_file(&m).unwrap();
    symlink(outside.join("look.json"), &m).unwrap();
    assert!(read_look(&folder(&root), "maniflink", true).unwrap_err().text.contains("look.json is a link"));
    // A hard link to a file elsewhere.
    put(&root, "hard", r#"{"kit":1}"#, "x");
    let h = folder(&root).join("hard").join(PAGE);
    std::fs::remove_file(&h).unwrap();
    std::fs::hard_link(outside.join("index.html"), &h).unwrap();
    assert!(read_look(&folder(&root), "hard", true).unwrap_err().text.contains("hard link"));
    // None of them hands the outside file over, and the list says why each can't be used.
    let l = list(&root);
    assert!(!l.to_string().contains("SECRET"));
    let looks = l["looks"].as_array().unwrap();
    assert!(looks.iter().all(|x| x["ok"] == false), "{l}");
}

#[test]
fn too_big_missing_and_bad_files_say_what_to_fix() {
    let root = temp();
    put(&root, "big", r#"{"kit":1}"#, &"x".repeat(MAX_PAGE as usize + 1));
    assert_eq!(read_look(&folder(&root), "big", true).unwrap_err().status, StatusCode::PAYLOAD_TOO_LARGE);
    put(&root, "nokit", r#"{"name":"A"}"#, "x");
    assert!(read_look(&folder(&root), "nokit", true).unwrap_err().text.contains("\"kit\""));
    put(&root, "badjson", "{", "x");
    assert!(read_look(&folder(&root), "badjson", true).unwrap_err().text.contains("valid JSON"));
    std::fs::create_dir_all(folder(&root).join("empty")).unwrap();
    assert!(read_look(&folder(&root), "empty", true).unwrap_err().text.contains("No look.json"));
    put(&root, "binary", r#"{"kit":1}"#, "");
    std::fs::write(folder(&root).join("binary").join(PAGE), [0xff, 0xfe, 0x00]).unwrap();
    assert!(read_look(&folder(&root), "binary", true).unwrap_err().text.contains("UTF-8"));
    assert_eq!(read_look(&folder(&root), "nothere", true).unwrap_err().status, StatusCode::NOT_FOUND);
    assert_eq!(read_look(&folder(&root), "../secret", true).unwrap_err().status, StatusCode::NOT_FOUND);
    // The list checks each page's size and type without reading it: a too big page is flagged, text isn't checked.
    let l = list(&root);
    let by = |id: &str| l["looks"].as_array().unwrap().iter().find(|x| x["id"] == id).cloned().unwrap();
    assert!(by("big")["problem"].as_str().unwrap().contains("too big"), "{l}");
    assert_eq!(by("binary")["ok"], true, "{l}");
    assert!(by("binary").get("html").is_none());
}

#[test]
fn the_list_skips_files_and_hidden_folders_and_flags_odd_names() {
    let root = temp();
    put(&root, "good", r#"{"kit":1}"#, "x");
    std::fs::write(folder(&root).join("notes.txt"), "x").unwrap();
    std::fs::create_dir_all(folder(&root).join(".git")).unwrap();
    std::fs::create_dir_all(folder(&root).join("Bad Name")).unwrap();
    let l = list(&root);
    let looks = l["looks"].as_array().unwrap();
    assert_eq!(looks.len(), 2, "{l}");
    assert_eq!(looks[0]["id"], "good");
    assert_eq!(looks[1]["id"], Value::Null);
    assert_eq!(looks[1]["name"], "Bad Name");
}

#[test]
fn the_list_is_capped() {
    let root = temp();
    for i in 0..(MAX_LOOKS + 3) {
        put(&root, &format!("l{i:03}"), r#"{"kit":1}"#, "x");
    }
    let l = list(&root);
    assert_eq!(l["looks"].as_array().unwrap().len(), MAX_LOOKS);
    assert_eq!(l["more"], 3);
}

#[test]
fn the_guide_is_put_in_place_once_and_replaces_a_link() {
    let root = temp();
    install_guide(&root).unwrap();
    let at = folder(&root).join(GUIDE_NAME);
    assert_eq!(std::fs::read_to_string(&at).unwrap(), GUIDE);
    // A link at the guide's name is replaced; the file it pointed at is left alone.
    let target = root.join("elsewhere.md");
    std::fs::write(&target, "mine").unwrap();
    std::fs::remove_file(&at).unwrap();
    symlink(&target, &at).unwrap();
    install_guide(&root).unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "mine");
    assert!(std::fs::symlink_metadata(&at).unwrap().is_file());
    assert_eq!(std::fs::read_to_string(&at).unwrap(), GUIDE);
}

#[test]
fn answers_are_data_with_locked_down_headers() {
    let root = temp();
    put(&root, "pixel", r#"{"kit":1}"#, "<script>1</script>");
    let r = answer(&root, Route::One("pixel".into()));
    assert_eq!(r.status(), StatusCode::OK);
    let h = r.headers();
    assert_eq!(h["content-type"], "application/json");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert!(h["content-security-policy"].to_str().unwrap().starts_with("sandbox"));
    assert_eq!(answer(&root, Route::NotFound).status(), StatusCode::NOT_FOUND);
}
