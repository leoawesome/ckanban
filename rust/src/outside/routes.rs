//! Which outside service answers a request (board mode, P2), in Bun's route order: `/api/mcp*` and `/api/agents*`
//! (`src/api/connections.ts`), `/api/remote` (`remote.ts`), `/api/passes*` (`passes.ts`) and `POST /api/bug-report`,
//! `/api/bug-report/draft` (`system.ts`). `automation-call` is the schedules routes' (R10), which call
//! `SignIn::pass_call`.

use std::sync::Arc;

use super::agents_admin::AgentsAdmin;
use super::bugreport::BugReports;
use super::cloudflare::setup::CfSetup;
use super::claude_signin::ClaudeSignIn;
use super::mcp::Mcp;
use super::phone::Phone;
use super::signin::SignIn;
use super::{Answer, Call};

pub struct Outside {
    pub mcp: Arc<Mcp>,
    pub signin: Arc<SignIn>,
    pub phone: Arc<Phone>,
    /// The agents install and uninstall (always set since P4).
    pub agents: Option<Arc<AgentsAdmin>>,
    pub bugs: Arc<BugReports>,
    /// Claude Code's own sign-in (`/api/claude-signin*`).
    pub claude: Arc<ClaudeSignIn>,
    /// Phone access through Cloudflare (`/api/remote/cloudflare*`).
    pub cloudflare: Arc<CfSetup>,
}

/// Whether one of the outside services answers this route (`parts`: the path after `/api/`).
pub fn claims(method: &str, parts: &[String], agents: bool) -> bool {
    match parts.first().map(String::as_str) {
        Some("mcp") | Some("passes") | Some("claude-signin") | Some("connections") => true,
        Some("connection-call") => parts.len() == 1,
        Some("agents") => agents,
        Some("remote") if parts.get(1).map(String::as_str) == Some("cloudflare") => matches!(method, "GET" | "POST" | "DELETE"),
        Some("remote") if parts == ["remote", "status"] => method == "GET",
        Some("remote") => parts.len() == 1 && (method == "GET" || method == "POST"),
        Some("bug-report") => method == "POST" && parts.len() <= 2,
        _ => false,
    }
}

/// Whether the route may ask `userOnly` (so the router checks the caller first; the check runs `lsof`).
pub fn may_ask_user(method: &str, parts: &[String]) -> bool {
    let cloudflare = parts.first().map(String::as_str) == Some("remote") && parts.get(1).map(String::as_str) == Some("cloudflare");
    (cloudflare || matches!(parts.first().map(String::as_str), Some("passes") | Some("claude-signin") | Some("connections"))) && method != "GET"
}

/// The user-only check of the Connections routes, made before the route is matched (a run gets 403 even for a path
/// that doesn't exist): adding or changing a tool decides what later runs start (a stdio command), a tool's settings
/// hold its keys (env values, headers), and registering the board with an agent changes that agent's settings. All
/// are for the user only, never a board run. `GET /api/mcp` (no settings) and `GET /api/agents` stay open: the MCP
/// tools read them. `Some((what, read))`; `read`: a GET, which needs no Origin (`guard::user_reads`).
pub fn user_gate(method: &str, parts: &[String]) -> Option<(&'static str, bool)> {
    match parts.first().map(String::as_str) {
        Some("mcp") if method != "GET" => Some(("Changing Claude's tools (Connections)", false)),
        Some("mcp") if parts.len() == 3 && parts[2] == "config" => Some(("Reading a tool's settings", true)),
        Some("agents") if method != "GET" => Some(("Connecting the board to Claude Code or Codex", false)),
        _ => None,
    }
}

/// A read that loads a connection's tools from the service (`GET /api/connections/:id/tools`, `/api/passes/:id/tools`):
/// the user's own browser may (a same-origin GET carries no Origin, so `guard::user_reads`); anyone else gets only
/// the kept list.
pub fn tools_read(method: &str, parts: &[String]) -> bool {
    method == "GET" && parts.len() == 3 && parts[2] == "tools" && matches!(parts[0].as_str(), "passes" | "connections")
}

impl Outside {
    pub async fn answer(&self, c: &Call<'_>) -> Option<Answer> {
        if let Some((what, _)) = user_gate(c.method, c.parts)
            && let Err(refused) = (c.user)(what)
        {
            return Some(refused);
        }
        match c.parts.first().map(String::as_str) {
            Some("mcp") => self.mcp.answer(c).await,
            Some("agents") => {
                let mcp = self.mcp.clone();
                let refresh = move || mcp.refresh();
                self.agents.as_ref()?.answer(c, &refresh).await
            }
            Some("remote") if c.parts.get(1).map(String::as_str) == Some("cloudflare") => self.cloudflare.answer(c).await,
            Some("remote") => self.phone.answer(c).await,
            Some("passes") | Some("connections") | Some("connection-call") => self.signin.answer(c).await,
            Some("bug-report") => self.bugs.answer(c).await,
            Some("claude-signin") => self.claude.answer(c).await,
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Vec<String> {
        s.split('/').map(str::to_string).collect()
    }

    #[test]
    fn claims_the_outside_routes_only() {
        assert!(claims("GET", &p("mcp"), true));
        assert!(claims("POST", &p("mcp/x/login"), true));
        assert!(claims("DELETE", &p("passes/abc"), true));
        assert!(claims("GET", &p("passes/oauth/callback"), true));
        assert!(claims("POST", &p("agents/claude/install"), true));
        assert!(!claims("POST", &p("agents/claude/install"), false));
        assert!(claims("GET", &p("remote"), true));
        assert!(claims("GET", &p("remote/status"), true));
        assert!(!claims("POST", &p("remote/status"), true));
        assert!(!claims("PUT", &p("remote"), true));
        assert!(!claims("GET", &p("remote/x"), true));
        assert!(claims("GET", &p("remote/cloudflare"), true));
        assert!(claims("DELETE", &p("remote/cloudflare/key"), true));
        assert!(may_ask_user("POST", &p("remote/cloudflare/setup")));
        assert!(!may_ask_user("GET", &p("remote/cloudflare")));
        assert!(!may_ask_user("POST", &p("remote")));
        assert!(tools_read("GET", &p("connections/abc/tools")) && tools_read("GET", &p("passes/abc/tools")));
        assert!(!tools_read("POST", &p("connections/abc/tools")) && !tools_read("GET", &p("mcp/abc/tools")) && !tools_read("GET", &p("connections/abc")));
        assert!(claims("POST", &p("bug-report/draft"), true));
        assert!(!claims("GET", &p("bug-report"), true));
        assert!(!claims("POST", &p("bug-report/a/b"), true));
        assert!(!claims("POST", &p("automation-call"), true));
        assert!(claims("GET", &p("connections"), true));
        assert!(claims("POST", &p("connection-call"), true));
        assert!(!claims("POST", &p("connection-call/x"), true));
        assert!(may_ask_user("PATCH", &p("connections/x")));
        assert!(!may_ask_user("GET", &p("connections")));
        // The per-call check never runs the user check (it trusts only the claim).
        assert!(!may_ask_user("POST", &p("connection-call")));
        assert!(may_ask_user("POST", &p("passes")));
        assert!(!may_ask_user("GET", &p("passes/x/tools")));
        assert!(!may_ask_user("POST", &p("mcp")));
        assert_eq!(user_gate("POST", &p("mcp")), Some(("Changing Claude's tools (Connections)", false)));
        assert_eq!(user_gate("DELETE", &p("mcp/x")), Some(("Changing Claude's tools (Connections)", false)));
        assert_eq!(user_gate("GET", &p("mcp/x/config")), Some(("Reading a tool's settings", true)));
        assert_eq!(user_gate("GET", &p("mcp")), None);
        assert_eq!(user_gate("GET", &p("agents")), None);
        assert!(user_gate("POST", &p("agents/codex/install")).is_some());
        assert_eq!(user_gate("POST", &p("passes")), None);
        assert!(claims("GET", &p("claude-signin"), true));
        assert!(may_ask_user("POST", &p("claude-signin/start")));
        assert!(!may_ask_user("GET", &p("claude-signin")));
    }
}
