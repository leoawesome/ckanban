//! The computer the board runs on, in the words the user reads: "Mac" on a Mac, "computer" on Linux.

/// What to call this computer in text the user reads ("this Mac" / "this computer").
pub const MACHINE: &str = if cfg!(target_os = "macos") { "Mac" } else { "computer" };

/// Whether this is a Mac.
pub const MAC: bool = cfg!(target_os = "macos");
