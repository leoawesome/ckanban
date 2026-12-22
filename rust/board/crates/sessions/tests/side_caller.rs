//! `extras::side_caller` for a board that works by its older setting: a pick that can't do the job stops there, and
//! Claude is never asked instead.
use ckanban_board_sessions::extras::side_caller;
use ckanban_board_sessions::runs::side_call::{SideCallInput, SideCallResult};
use std::os::unix::fs::PermissionsExt;

/// One test: the environment is this program's own, set once.
#[tokio::test]
async fn a_pick_that_can_t_do_it_is_an_error_and_never_another_ai() {
    let d = tempfile::tempdir().unwrap();
    let asked = d.path().join("claude-asked");
    let bin = d.path().join("claude");
    std::fs::write(&bin, format!("#!/bin/sh\ntouch '{}'\necho '{{\"is_error\":false,\"result\":\"From Claude\"}}'\n", asked.display())).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    // SAFETY: the only test of this program, before anything else reads it.
    unsafe {
        std::env::set_var("CKANBAN_HOME", d.path().join("data"));
        std::env::set_var("CKANBAN_CLAUDE_BIN", &bin);
        for k in ["CKANBAN_GROK_BIN", "CKANBAN_CODEX_BIN", "CKANBAN_GEMINI_BIN"] {
            std::env::set_var(k, d.path().join("not-there"));
        }
    }
    let side = side_caller(None);
    for (board, ai, words) in [("a", "gemini", "Gemini can't do small jobs"), ("b", "grok", "Grok"), ("c", "codex", "Codex")] {
        let dir = d.path().join("data/profiles").join(board);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("profile.json"), format!(r#"{{"slug":"{board}","helperProvider":"{ai}","codexModel":"gpt-x"}}"#)).unwrap();
        let r = side(SideCallInput { prompt: "Private".into(), board: Some(board.into()), ..Default::default() }).await;
        let SideCallResult::Err { error, .. } = r else { panic!("{ai}: {r:?}") };
        assert!(error.contains(words), "{ai}: {error}");
        assert!(!asked.exists(), "{ai} fell back to Claude");
    }
    side(SideCallInput { prompt: "Hello".into(), ..Default::default() }).await;
    assert!(asked.exists(), "no pick is Claude");
}
