//! This program's own file, for starting it again and for the commands the board writes for AIs.

use std::io;
use std::path::{Path, PathBuf};

/// This program's path. Use this, never `std::env::current_exe()`: after an update has put a new file in its place,
/// Linux names the running program "/…/ckanban (deleted)" until the restart, and nothing can be started by that name.
pub fn this_program() -> io::Result<PathBuf> {
    std::env::current_exe().map(|p| still_there(&p))
}

/// `this_program` as text, "ckanban" when the system can't tell.
pub fn this_program_text() -> String {
    this_program().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "ckanban".into())
}

/// `p` without Linux's " (deleted)", only when no file has the full name and one has the shorter name.
fn still_there(p: &Path) -> PathBuf {
    let short = p.to_str().and_then(|s| s.strip_suffix(" (deleted)")).map(PathBuf::from);
    short.filter(|s| !p.exists() && s.exists()).unwrap_or_else(|| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_an_update_replaced_goes_by_its_own_name() {
        let dir = std::env::temp_dir().join(format!("ckanban-this-program-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (app, marked) = (dir.join("ckanban"), dir.join("ckanban (deleted)"));
        // Gone altogether: the name stays as the system gave it.
        assert_eq!(still_there(&marked), marked);
        std::fs::write(&app, "new").unwrap();
        assert_eq!(still_there(&marked), app);
        assert_eq!(still_there(&app), app);
        // A file that is really called that.
        std::fs::write(&marked, "odd").unwrap();
        assert_eq!(still_there(&marked), marked);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
