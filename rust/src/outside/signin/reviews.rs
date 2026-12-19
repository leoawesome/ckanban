//! Look around only reads the current project's open review requests.
//! No renewal, discovery of credentials, local programs or shared run sessions.
use super::{Http, HttpMcp, SignIn, field, shape};
use ckanban_board::runs::connections::ReviewRead;
use serde_json::json;
use std::{sync::Arc, time::Duration};

const TOOL: &str = "search_pull_requests";
const FAILED: &str = "Could not read review requests";
const UNSUPPORTED: &str = "No supported read for this connection";

impl SignIn {
    pub(super) fn reviews(
        self: &Arc<Self>,
        board: &str,
        id: &str,
        repo: &str,
    ) -> Result<(String, ReviewRead), &'static str> {
        let p = self.store.get(id).ok_or("Connection removed")?;
        if !shape::is_connection(&p)
            || !shape::connected(&p)
            || !shape::ai_on(&p, "claude")
            || !shape::on_board(&p, board)
            || !shape::automations_of(&p)
        {
            return Err("Connection unavailable for this routine");
        }
        let url = field(&p, "url");
        let address = url::Url::parse(&url).map_err(|_| UNSUPPORTED)?;
        // GitHub's hosted server or a local GitHub MCP proxy explicitly configured as github.
        if !(address.scheme() == "https" && address.host_str() == Some("api.githubcopilot.com")
            || address.host_str() == Some("127.0.0.1")
                && shape::slug_of(&p) == "github"
                && matches!(address.scheme(), "https" | "http"))
        {
            return Err(UNSUPPORTED);
        }
        let token = match field(&p, "kind").as_str() {
            "key" => field(&p, "secret"),
            "mcp" => p
                .get("tokens")
                .and_then(|t| t["access"].as_str())
                .ok_or(FAILED)?
                .to_owned(),
            _ => return Err(UNSUPPORTED),
        };
        if repo.is_empty() {
            return Err("Needs a GitHub project origin");
        }
        let scope = crate::mcp::sha256::hex(json!([p, repo]).to_string().as_bytes());
        let args = json!({"query":format!("repo:{repo} is:open review-requested:@me"),"sort":"updated","order":"desc","perPage":5,"page":1});
        let me = self.clone();
        let id = id.to_owned();
        let read = async move {
            let mut client = HttpMcp::new(Http::for_reviews().map_err(|_| FAILED)?, &url, &token)
                .with_headers(shape::headers_of(&p));
            let result = async {
                let tools = client.list_tools().await.map_err(|_| FAILED)?;
                if !tools
                    .iter()
                    .any(|t| t["name"] == TOOL && t["annotations"]["readOnlyHint"] == true)
                {
                    return Err(UNSUPPORTED);
                }
                if me.get(&id).await.as_ref() != Some(&p) {
                    return Err("Connection changed");
                }
                let v = client.call(TOOL, args).await.map_err(|_| FAILED)?;
                if !v["items"].is_array() {
                    return Err(FAILED);
                }
                Ok(v)
            }
            .await;
            client.close().await;
            result
        };
        Ok((
            scope,
            Box::pin(async move {
                tokio::time::timeout(Duration::from_secs(8), read)
                    .await
                    .map_err(|_| FAILED)?
            }),
        ))
    }
}
