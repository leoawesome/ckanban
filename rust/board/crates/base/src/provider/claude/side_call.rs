//! A side call as Claude Code makes it (`src/runs/side-call.ts`): one short `claude -p` answer on the cheapest model,
//! outside any ticket's session. No resume, no tools (a reading call gets read-only file tools), no MCP servers, no
//! skills, no user hooks, nothing saved as a session. The board asks through `Provider::side_call`.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use ckanban_core::claude_accounts::{self, Why};
use ckanban_core::time::now_ms;

use super::runner::Credit;
use super::{accounts, install as claude};
use crate::runs::js;
use crate::runs::side_call::{SideCallInput, SideCallResult};

/// Tools a reading call may be given: none of them change files or run commands.
pub const READ_TOOLS: [&str; 3] = ["Read", "Grep", "Glob"];
/// Turns a reading call may take (each tool use is one).
const READ_TURNS: u32 = 20;
/// After TERM, how long a call stopped for extra credit gets before KILL.
const KILL_AFTER: Duration = Duration::from_secs(5);

/// `sideCallArgs`.
pub fn side_call_args(i: &SideCallInput) -> Vec<String> {
    args_as(i, false)
}

/// `events`: every event as it comes, instead of the answer alone: only those say that extra credit is in use.
fn args_as(i: &SideCallInput, events: bool) -> Vec<String> {
    let tools: Vec<&str> = i.tools.iter().map(String::as_str).filter(|t| READ_TOOLS.contains(t)).collect();
    let mut a: Vec<String> = ["-p", "--output-format", "json", "--model", i.model.as_deref().unwrap_or("haiku"), "--no-session-persistence", "--tools"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    a.push(tools.join(","));
    if events {
        a[2] = "stream-json".into();
        a.push("--verbose".into());
    }
    if in_parts(i) {
        a.extend(["--input-format".to_string(), "stream-json".into()]);
    }
    if let Some(s) = &i.json_schema {
        a.extend(["--json-schema".to_string(), js::stringify(s)]);
    }
    if !tools.is_empty() {
        a.extend(["--max-turns".to_string(), READ_TURNS.to_string(), "--settings".into(), r#"{"disableAllHooks":true}"#.into()]);
    }
    a.extend(["--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project", "--system-prompt"].iter().map(|s| s.to_string()));
    a.push(i.system.clone());
    a
}

/// It goes in as one message with several parts, not as a text.
fn in_parts(i: &SideCallInput) -> bool {
    !i.more.is_empty() || !i.files.is_empty()
}

/// What goes to stdin: the prompt as it is, or one message with a part for each file (its label first), the prompt and each text after it. A part
/// that was sent in a call minutes ago is read from Claude's cache.
fn input_of(i: &SideCallInput) -> String {
    if !in_parts(i) {
        return i.prompt.clone();
    }
    let text = |t: &String| serde_json::json!({ "type": "text", "text": t });
    let mut parts: Vec<Value> = vec![];
    for f in &i.files {
        let kind = if f.media.starts_with("image/") { "image" } else { "document" };
        let data = base64::engine::general_purpose::STANDARD.encode(&f.bytes);
        parts.push(text(&f.label));
        parts.push(serde_json::json!({ "type": kind, "source": { "type": "base64", "media_type": f.media, "data": data } }));
    }
    parts.extend(std::iter::once(&i.prompt).chain(&i.more).map(text));
    format!("{}\n", js::stringify(&serde_json::json!({ "type": "user", "message": { "role": "user", "content": parts } })))
}

/// Environment variables that mark a process as a child of a Claude session (`PARENT_MARKERS` in `artifact.ts`).
const PARENT_MARKERS: [&str; 9] = [
    "CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_PID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH",
];

/// `helperEnv`: the environment minus the parent session's markers, with artifacts never opened in a browser.
pub fn helper_env(env: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = env.into_iter().filter(|(k, _)| !PARENT_MARKERS.contains(&k.as_str()) && k != "CLAUDE_CODE_ARTIFACT_AUTO_OPEN").collect();
    out.push(("CLAUDE_CODE_ARTIFACT_AUTO_OPEN".into(), "0".into()));
    out
}

/// `makeSideCaller`'s options.
#[derive(Debug, Clone, Default)]
pub struct SideCaller {
    pub bin: Option<String>,
    /// Default folder for calls without their own (default `<data>/side-calls`).
    pub cwd: Option<PathBuf>,
    /// The environment calls get (default this process's, PATH with the folder `find_claude` found first).
    pub env: Option<Vec<(String, String)>>,
}

impl SideCaller {
    /// The answer. With several Claude accounts, a call that hits a limit is asked again with the next one. While "Use
    /// extra credit" is off, a call that goes on with it is stopped as one that hit the limit, and none starts on an
    /// account known to be full.
    pub async fn call(&self, i: SideCallInput) -> SideCallResult {
        let own_env = self.env.is_some();
        let pool = claude_accounts::pool().cloned().filter(|p| !own_env && p.on_plan(&Default::default()));
        let Some(pool) = pool.filter(|p| p.several() || !p.credit()) else { return self.ask(&i, None, false).await.0 };
        let several = pool.several();
        let model = i.model.clone().unwrap_or_else(|| "haiku".into());
        let mut seat = if several { pool.seat(Some(&model)).await } else { pool.main_seat() };
        let (mut spent, mut left) = (0.0, claude_accounts::MAX_ACCOUNTS);
        loop {
            let (p, id, m) = (pool.clone(), seat.id.clone(), model.clone());
            let held = tokio::task::spawn_blocking(move || p.held_until(&id, Some(&m), now_ms())).await.ok().flatten();
            if let Some(until) = held {
                return SideCallResult::Err { error: accounts::limit_words(&pool, "usage", Some(until), now_ms()), cost_usd: Some(spent).filter(|s| *s > 0.0) };
            }
            let (r, credit) = self.ask(&i, seat.dir.as_deref(), !pool.credit()).await;
            if let Some(c) = &credit {
                accounts::keep_credit(&pool, &seat.id, c, Some(&model), now_ms()).await;
            }
            let (error, cost) = match (r, &credit) {
                (SideCallResult::Ok { text, cost_usd, model, by }, _) => return SideCallResult::Ok { text, cost_usd: cost_usd + spent, model, by },
                (SideCallResult::Err { cost_usd, .. }, Some(c)) => (accounts::limit_words(&pool, &c.name, c.reset, now_ms()), cost_usd),
                (SideCallResult::Err { error, cost_usd }, None) => (error, cost_usd),
            };
            spent += cost.unwrap_or(0.0);
            left -= 1;
            let why = if crate::runs::retry::is_limit_text(&error) {
                Some(Why::Limit)
            } else {
                super::hints::login_words(&error).then_some(Why::SignedOut)
            };
            // With one account the marks count only while extra credit is off.
            if let Some(why) = why.filter(|_| several || !pool.credit()) {
                if credit.is_none() {
                    let (p, id, e) = (pool.clone(), seat.id.clone(), error.clone());
                    let _ = tokio::task::spawn_blocking(move || accounts::note_limit(&p, &id, why, None, &e, now_ms())).await;
                }
                if several
                    && left > 0
                    && let Some(next) = pool.seat_after(&seat.id, why, Some(&model), &[]).await
                {
                    seat = next;
                    continue;
                }
            }
            return SideCallResult::Err { error, cost_usd: Some(spent).filter(|s| *s > 0.0) };
        }
    }

    /// One call, and what it said of extra credit. `no_credit`: it is stopped once it says it uses that.
    async fn ask(&self, i: &SideCallInput, account: Option<&std::path::Path>, no_credit: bool) -> (SideCallResult, Option<Credit>) {
        let cwd = i.cwd.clone().or_else(|| self.cwd.clone()).unwrap_or_else(|| ckanban_core::DataDir::from_env().root.join("side-calls"));
        let _ = tokio::fs::create_dir_all(&cwd).await;
        let bin = self.bin.clone().or_else(|| std::env::var("CKANBAN_CLAUDE_BIN").ok()).unwrap_or_else(|| "claude".into());
        let env = self.env.clone().unwrap_or_else(|| {
            std::env::vars().map(|(k, v)| if k == "PATH" { (k, claude::path_for_runs(&v)) } else { (k, v) }).collect()
        });
        let mut cmd = tokio::process::Command::new(&bin);
        // Parts of a message go in as events, and then the answer comes as events too.
        let events = no_credit || in_parts(i);
        cmd.args(args_as(i, events)).current_dir(&cwd).env_clear().envs(helper_env(env));
        if let Some(dir) = account {
            cmd.env("CLAUDE_CONFIG_DIR", dir);
        }
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let starting = crate::provider::tools::ready(crate::provider::CLAUDE).await;
        let Ok(mut child) = cmd.spawn() else {
            return (SideCallResult::Err { error: "Claude Code isn't installed or isn't on PATH".into(), cost_usd: None }, None);
        };
        drop(starting);
        let model = i.model.clone().unwrap_or_else(|| "haiku".into());
        let mut stdin = child.stdin.take();
        let prompt = input_of(i);
        let writer = tokio::spawn(async move {
            if let Some(s) = stdin.as_mut() {
                let _ = s.write_all(prompt.as_bytes()).await;
            }
            drop(stdin);
        });
        let out = child.stdout.take();
        let mut err = child.stderr.take();
        let pid = child.id();
        let over = tokio::sync::Notify::new();
        let read_out = async {
            let mut b = Vec::new();
            let Some(mut o) = out else { return (b, None) };
            if !events {
                let _ = o.read_to_end(&mut b).await;
                return (b, None);
            }
            // Only the result line is the answer (and words that aren't events, such as a start that failed).
            let (mut credit, mut answered) = (None, false);
            let mut lines = BufReader::new(o);
            let mut line = Vec::new();
            while lines.read_until(b'\n', &mut line).await.is_ok_and(|n| n > 0) {
                let ev = js::parse(&String::from_utf8_lossy(&line)).filter(Value::is_object);
                if let Some(now) = ev.as_ref().and_then(super::runner::credit_of) {
                    credit = now;
                    if no_credit && credit.is_some() && !answered {
                        over.notify_one();
                        return (Vec::new(), credit);
                    }
                }
                let result = ev.as_ref().is_some_and(|e| e.get("type").and_then(Value::as_str) == Some("result"));
                answered |= result;
                if result || ev.is_none() {
                    b.append(&mut line);
                }
                line.clear();
            }
            (b, credit)
        };
        let read_err = async move {
            let mut b = Vec::new();
            if let Some(e) = err.as_mut() {
                let _ = e.read_to_end(&mut b).await;
            }
            b
        };
        let timeout = Duration::from_millis(i.timeout_ms.unwrap_or(90_000));
        let waited = async {
            tokio::select! {
                s = child.wait() => s.ok(),
                _ = tokio::time::sleep(timeout) => {
                    // `p.kill()`: SIGTERM, then the call ends when the process does.
                    if let Some(p) = pid {
                        unsafe { libc::kill(p as i32, libc::SIGTERM) };
                    }
                    child.wait().await.ok()
                }
                _ = over.notified() => {
                    if let Some(p) = pid {
                        unsafe { libc::kill(p as i32, libc::SIGTERM) };
                    }
                    if let Ok(s) = tokio::time::timeout(KILL_AFTER, child.wait()).await {
                        return s.ok();
                    }
                    let _ = child.start_kill();
                    child.wait().await.ok()
                }
            }
        };
        let (status, (out, credit), err) = tokio::join!(waited, read_out, read_err);
        let _ = writer.await;
        let code = status.map(super::runner::exit_code).unwrap_or(-1);
        (parse_side_result(&String::from_utf8_lossy(&out), code, &String::from_utf8_lossy(&err), &model), credit)
    }
}

/// `parseSideResult`: the answer and cost from `claude -p --output-format json`.
pub fn parse_side_result(out: &str, code: i32, err: &str, model: &str) -> SideCallResult {
    let r = js::parse(js::trim(out)).filter(|v| v.is_object() || v.is_array());
    let Some(r) = r else {
        let msg = [js::trim(err), js::trim(out)].into_iter().find(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| format!("claude exited with code {code}"));
        let lines: Vec<&str> = msg.split('\n').collect();
        return SideCallResult::Err { error: lines[lines.len().saturating_sub(2)..].join(" "), cost_usd: None };
    };
    // With --json-schema the answer is in structured_output (result may be empty or prose).
    let structured = match r.get("structured_output") {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::stringify(v),
    };
    let text = if structured.is_empty() { r.get("result").and_then(Value::as_str).map(|t| js::trim(t).to_string()).unwrap_or_default() } else { structured };
    let cost_usd = r.get("total_cost_usd").and_then(Value::as_f64).filter(|c| *c > 0.0).unwrap_or(0.0);
    if js::truthy(r.get("is_error")) || text.is_empty() {
        let error = if text.is_empty() {
            let sub = match r.get("subtype") {
                None | Some(Value::Null) => "unknown".to_string(),
                Some(v) => js::to_string(v),
            };
            format!("claude answered with an error ({sub})")
        } else {
            text
        };
        return SideCallResult::Err { error, cost_usd: (cost_usd > 0.0).then_some(cost_usd) };
    }
    let used = match r.get("modelUsage") {
        Some(Value::Object(m)) => m.keys().next().cloned(),
        Some(Value::Array(a)) => (!a.is_empty()).then(|| "0".to_string()),
        _ => None,
    };
    SideCallResult::Ok { text, cost_usd, model: used.unwrap_or_else(|| model.to_string()), by: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runs::side_call::SideFile;

    #[test]
    fn texts_after_the_prompt_are_parts_of_one_message() {
        let mut i = SideCallInput { prompt: "p".into(), ..Default::default() };
        assert_eq!(input_of(&i), "p");
        assert!(!args_as(&i, false).contains(&"--input-format".to_string()));
        i.more = vec!["found \"x\"".into(), "and y".into()];
        let v: Value = serde_json::from_str(&input_of(&i)).unwrap();
        assert_eq!(v["message"]["content"], serde_json::json!([{ "type": "text", "text": "p" }, { "type": "text", "text": "found \"x\"" }, { "type": "text", "text": "and y" }]));
        let a = args_as(&i, true);
        assert!(a.windows(2).any(|w| w == ["--input-format", "stream-json"]) && a.windows(2).any(|w| w == ["--tools", ""]), "still without a tool");
        assert_eq!(i.in_one().prompt, "p\n\nfound \"x\"\n\nand y");
        let file = |media| SideFile { label: "one".into(), media, bytes: b"hi".to_vec().into() };
        let i = SideCallInput { prompt: "p".into(), files: vec![file("image/png"), file("application/pdf")], ..Default::default() };
        let v: Value = serde_json::from_str(&input_of(&i)).unwrap();
        let kinds: Vec<&str> = v["message"]["content"].as_array().unwrap().iter().map(|p| p["type"].as_str().unwrap()).collect();
        assert_eq!((kinds, &v["message"]["content"][1]["source"]["data"]), (vec!["text", "image", "text", "document", "text"], &Value::from("aGk=")));
        assert!(args_as(&i, true).windows(2).any(|w| w == ["--tools", ""]), "still without a tool");
    }

    #[test]
    fn parses_answers() {
        let ok = parse_side_result(r#"{"result":" hi ","total_cost_usd":0.002,"modelUsage":{"claude-haiku-5-5":{}}}"#, 0, "", "haiku");
        assert_eq!(ok, SideCallResult::Ok { text: "hi".into(), cost_usd: 0.002, model: "claude-haiku-5-5".into(), by: None });
        let bad = parse_side_result("oops\nline2\nline3", 1, "", "haiku");
        assert_eq!(bad, SideCallResult::Err { error: "line2 line3".into(), cost_usd: None });
    }
}
