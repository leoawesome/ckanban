//! The provider's fork and discard (ask_ticket's copy of a ticket's conversation), on Claude's transcripts in a
//! throwaway `CLAUDE_CONFIG_DIR`. One test in its own process: it sets that variable.

use ckanban_board_base::provider::Provider;
use ckanban_board_base::provider::claude::ClaudeProvider;
use ckanban_board_base::provider::claude::install::encode_project_dir;

#[test]
fn fork_copies_a_conversation_under_a_new_id_and_discard_deletes_the_copy() {
    let config = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    // SAFETY: the only test in this binary, set before anything reads it.
    unsafe { std::env::set_var("CLAUDE_CONFIG_DIR", config.path()) };
    let cwd = std::fs::canonicalize(work.path()).unwrap();
    let folder = config.path().join("projects").join(encode_project_dir(&cwd.to_string_lossy()));
    std::fs::create_dir_all(&folder).unwrap();
    let original = "{\"type\":\"user\",\"sessionId\":\"s-1\",\"message\":{\"content\":\"hi\"}}\n{\"type\":\"assistant\",\"sessionId\":\"s-1\"}";
    std::fs::write(folder.join("s-1.jsonl"), original).unwrap();

    let p = ClaudeProvider::new("claude");
    let id = p.fork("s-1", &cwd).unwrap();
    assert_ne!(id, "s-1");
    let copy = p.history().transcript(&id).expect("the copy is a conversation of its own");
    assert_eq!(copy, folder.join(format!("{id}.jsonl")));
    let text = std::fs::read_to_string(&copy).unwrap();
    assert_eq!(text, original.replace("\"s-1\"", &format!("\"{id}\"")), "every line now names the copy");
    assert_eq!(std::fs::read_to_string(folder.join("s-1.jsonl")).unwrap(), original, "the original is untouched");

    p.discard(&id);
    assert!(p.history().transcript(&id).is_none());
    assert!(p.history().transcript("s-1").is_some());
    assert!(p.fork("missing", &cwd).is_err());
}
