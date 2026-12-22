//! Branch for an ACP agent: one short process that copies a conversation (`Dialect::fork_call`), then exits. Started
//! as a run would be (its program and PATH, no run's identity), with no prompt.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use super::dialect::Dialect;
use super::rpc;

/// How long the whole copy may take (start, handshake, sign-in, the copy).
const COPY_WAIT: Duration = Duration::from_secs(90);

type Lines = tokio::io::Lines<BufReader<tokio::process::ChildStdout>>;

/// The agent's side of the copy: requests out, answers in.
struct Talk {
    stdin: tokio::process::ChildStdin,
    lines: Lines,
    next: u64,
    name: &'static str,
}

impl Talk {
    /// Request `method`; its result, or its error's words.
    async fn ask(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        self.stdin.write_all(rpc::request(id, method, params).as_bytes()).await.map_err(|e| e.to_string())?;
        self.stdin.flush().await.map_err(|e| e.to_string())?;
        while let Ok(Some(l)) = self.lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&l) else { continue };
            // A request of the agent's own (none is expected): refused, so it never waits on the board.
            if let (Some(_), Some(rid)) = (v.get("method"), v.get("id")) {
                let _ = self.stdin.write_all(rpc::reply(rid, Err((-32601, "not available".into()))).as_bytes()).await;
                continue;
            }
            if v.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(e) = v.get("error").filter(|e| !e.is_null()) {
                    return Err(rpc::error_words(e));
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        Err(format!("{} ended before it answered", self.name))
    }
}

/// Copies conversation `from` (kept in `from_cwd`) into one that works in `to_cwd`; the copy's id.
pub async fn copy(d: &dyn Dialect, from: &str, from_cwd: &Path, to_cwd: &Path) -> Result<String, String> {
    let name = d.name();
    let program = d.program().ok_or_else(|| format!("{name} isn't installed on this Mac"))?;
    let starting = crate::provider::tools::ready(d.id()).await;
    let run = async {
        let path = super::runner::path_for_runs(&std::env::var("PATH").unwrap_or_default(), &d.extra_path());
        let mut child = tokio::process::Command::new(&program)
            .args(d.args(false))
            .current_dir(from_cwd)
            .env("PATH", path)
            .env_remove("CKANBAN_TICKET")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("{name} didn't start: {e}"))?;
        drop(starting);
        let stdin = child.stdin.take().ok_or("no input")?;
        let lines = BufReader::new(child.stdout.take().ok_or("no output")?).lines();
        let mut t = Talk { stdin, lines, next: 0, name };
        let init = t.ask("initialize", rpc::initialize_params()).await.map_err(|e| format!("{name} didn't start: {e}"))?;
        if let Some(m) = d.auth_method(&init) {
            t.ask("authenticate", json!({ "methodId": m })).await.map_err(|e| format!("{name} isn't signed in: {e}"))?;
        }
        let (method, params) = d.fork_call(from, from_cwd, to_cwd);
        let r = t.ask(&method, params).await.map_err(|e| format!("{name} couldn't copy the conversation: {e}"))?;
        drop(t);
        if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
        d.forked_id(&r).ok_or_else(|| format!("{name} copied the conversation but gave no id"))
    };
    tokio::time::timeout(COPY_WAIT, run).await.unwrap_or_else(|_| Err(format!("{name} didn't answer, so the conversation wasn't copied")))
}
