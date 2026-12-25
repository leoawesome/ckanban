//! The Cloudflare API calls of the setup, with the user's key (`Authorization: Bearer`). Every call goes through
//! `Http`, so tests answer them with a fake (`setup::tests`) or a fake server (`CKANBAN_CF_API`, the contract test);
//! the real one is `api.cloudflare.com/client/v4`.
//!
//! The key is never logged and never part of an error message: errors carry Cloudflare's own `errors[].message`, or
//! reqwest's text, which names the URL only (the key travels in a header).

use std::sync::Arc;
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};

/// Cloudflare's API, unless `CKANBAN_CF_API` points elsewhere (tests).
pub const API_BASE: &str = "https://api.cloudflare.com/client/v4";
const TIMEOUT: Duration = Duration::from_secs(20);

/// A failed call: the HTTP status (0: Cloudflare couldn't be reached) and a plain message.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn not_found(&self) -> bool {
        self.status == 404
    }
}

/// One API call: method, path after the base (e.g. `/zones?name=x`), JSON body. Ok is the envelope's `result`.
pub trait Http: Send + Sync {
    fn call(&self, method: &str, path: &str, body: Option<Value>) -> BoxFuture<'static, Result<Value, ApiError>>;
}

/// Makes the `Http` for a key (the real one, or a fake in tests).
pub type Connect = Arc<dyn Fn(&str) -> Arc<dyn Http> + Send + Sync>;

/// Cloudflare's API address. `CKANBAN_CF_API` (tests only) counts only when it is a fake on this Mac's loopback, never
/// another address: the key goes wherever it points.
fn api_base(over: Option<&str>) -> String {
    over.filter(|b| super::token::loopback_url(b)).unwrap_or(API_BASE).to_string()
}

pub fn real_connect() -> Connect {
    Arc::new(|key: &str| -> Arc<dyn Http> {
        let base = api_base(std::env::var("CKANBAN_CF_API").ok().as_deref());
        Arc::new(Real { base: base.trim_end_matches('/').to_string(), key: key.to_string(), client: reqwest::Client::builder().timeout(TIMEOUT).build().unwrap_or_default() })
    })
}

struct Real {
    base: String,
    key: String,
    client: reqwest::Client,
}

impl Http for Real {
    fn call(&self, method: &str, path: &str, body: Option<Value>) -> BoxFuture<'static, Result<Value, ApiError>> {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut req = self.client.request(m, format!("{}{}", self.base, path)).bearer_auth(&self.key);
        if let Some(b) = body {
            req = req.header("content-type", "application/json").body(b.to_string());
        }
        async move {
            let res = req.send().await.map_err(|e| ApiError { status: 0, message: format!("couldn't reach Cloudflare ({})", e.without_url()) })?;
            let status = res.status().as_u16();
            let text = res.text().await.unwrap_or_default();
            envelope(status, &text)
        }
        .boxed()
    }
}

/// Reads Cloudflare's `{success, errors, result}` answer.
pub fn envelope(status: u16, text: &str) -> Result<Value, ApiError> {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let ok = v.get("success").and_then(Value::as_bool).unwrap_or(false);
    if (200..300).contains(&status) && ok {
        return Ok(v.get("result").cloned().unwrap_or(Value::Null));
    }
    let said: Vec<String> = v
        .get("errors")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|e| e.get("message").and_then(Value::as_str)).map(str::to_string).collect())
        .unwrap_or_default();
    let message = if said.is_empty() { format!("Cloudflare answered {status}") } else { said.join("; ") };
    Err(ApiError { status: if (200..300).contains(&status) { 502 } else { status }, message })
}

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// A domain (zone) on the account.
#[derive(Debug, Clone, PartialEq)]
pub struct Zone {
    pub id: String,
    pub name: String,
    pub account_id: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub id: String,
    pub kind: String,
    pub content: String,
    pub comment: String,
}

/// The comment on the address people share a ticket at: how the board knows a record as its own.
pub const SHARE_COMMENT: &str = "Made by ckanban for sharing tickets";

/// The calls the setup makes, on top of `Http`.
pub struct Cloudflare {
    http: Arc<dyn Http>,
}

/// The DNS target of a tunnel.
pub fn tunnel_target(tunnel_id: &str) -> String {
    format!("{tunnel_id}.cfargotunnel.com")
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

impl Cloudflare {
    pub fn new(http: Arc<dyn Http>) -> Self {
        Cloudflare { http }
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
        self.http.call(method, path, body).await
    }

    /// The key's state (`active` when usable).
    pub async fn verify(&self) -> Result<String, ApiError> {
        Ok(text(&self.call("GET", "/user/tokens/verify", None).await?, "status"))
    }

    /// The domain on the account that holds `host`: the longest matching name (`leo.ckanban.dev` -> `ckanban.dev`).
    pub async fn find_zone(&self, host: &str) -> Result<Option<Zone>, ApiError> {
        let labels: Vec<&str> = host.split('.').collect();
        for i in 0..labels.len().saturating_sub(1) {
            let name = labels[i..].join(".");
            let r = self.call("GET", &format!("/zones?name={}", enc(&name)), None).await?;
            if let Some(z) = r.as_array().and_then(|a| a.iter().find(|z| text(z, "name") == name)) {
                return Ok(Some(Zone { id: text(z, "id"), name, account_id: z.get("account").map(|a| text(a, "id")).unwrap_or_default(), status: text(z, "status") }));
            }
        }
        Ok(None)
    }

    /// The Zero Trust team's address (`auth_domain`), e.g. `spring-boat-13da.cloudflareaccess.com`.
    pub async fn team_domain(&self, account: &str) -> Result<String, ApiError> {
        Ok(text(&self.call("GET", &format!("/accounts/{account}/access/organizations"), None).await?, "auth_domain"))
    }

    /// A tunnel that isn't deleted, by exact name.
    pub async fn find_tunnel(&self, account: &str, name: &str) -> Result<Option<String>, ApiError> {
        let r = self.call("GET", &format!("/accounts/{account}/cfd_tunnel?is_deleted=false&name={}", enc(name)), None).await?;
        Ok(r.as_array().and_then(|a| a.iter().find(|t| text(t, "name") == name && t.get("deleted_at").is_none_or(Value::is_null))).map(|t| text(t, "id")))
    }

    /// The tunnel's state (`healthy`, `degraded`, `down`, `inactive`); None when it no longer exists.
    pub async fn tunnel_status(&self, account: &str, id: &str) -> Result<Option<String>, ApiError> {
        match self.call("GET", &format!("/accounts/{account}/cfd_tunnel/{id}"), None).await {
            Ok(t) if t.get("deleted_at").is_some_and(|d| !d.is_null()) => Ok(None),
            Ok(t) => Ok(Some(text(&t, "status"))),
            Err(e) if e.not_found() => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// A remotely managed tunnel (its settings live in Cloudflare; no `cloudflared tunnel login` needed).
    pub async fn create_tunnel(&self, account: &str, name: &str) -> Result<String, ApiError> {
        let t = self.call("POST", &format!("/accounts/{account}/cfd_tunnel"), Some(json!({ "name": name, "config_src": "cloudflare" }))).await?;
        let id = text(&t, "id");
        if id.is_empty() {
            return Err(ApiError { status: 502, message: "Cloudflare made the tunnel but sent no id".into() });
        }
        Ok(id)
    }

    /// The tunnel sends `host` to the gate port only, and the share address (`crate::share`), while it is open, to the
    /// share port; everything else gets a 404. The whole list is written each time, so every caller names both.
    pub async fn route_tunnel(&self, account: &str, id: &str, host: &str, gate_port: u16, share: Option<(&str, u16)>) -> Result<(), ApiError> {
        let mut ingress = vec![json!({ "hostname": host, "service": format!("http://127.0.0.1:{gate_port}") })];
        ingress.extend(share.map(|(h, port)| json!({ "hostname": h, "service": format!("http://127.0.0.1:{port}") })));
        ingress.push(json!({ "service": "http_status:404" }));
        let config = json!({ "config": { "ingress": ingress } });
        self.call("PUT", &format!("/accounts/{account}/cfd_tunnel/{id}/configurations"), Some(config)).await.map(|_| ())
    }

    /// The token `cloudflared tunnel run` needs (a secret: saved in a 0600 file, never shown).
    pub async fn tunnel_token(&self, account: &str, id: &str) -> Result<String, ApiError> {
        match self.call("GET", &format!("/accounts/{account}/cfd_tunnel/{id}/token"), None).await? {
            Value::String(t) if !t.is_empty() => Ok(t),
            _ => Err(ApiError { status: 502, message: "Cloudflare sent no tunnel token".into() }),
        }
    }

    /// Ends the tunnel's leftover connections, then deletes it; already gone counts as done.
    pub async fn delete_tunnel(&self, account: &str, id: &str) -> Result<(), ApiError> {
        match self.call("DELETE", &format!("/accounts/{account}/cfd_tunnel/{id}/connections"), None).await {
            Err(e) if e.not_found() => return Ok(()),
            _ => {}
        }
        gone_ok(self.call("DELETE", &format!("/accounts/{account}/cfd_tunnel/{id}"), None).await)
    }

    /// Every DNS record of exactly `host`.
    pub async fn records(&self, zone: &str, host: &str) -> Result<Vec<Record>, ApiError> {
        let r = self.call("GET", &format!("/zones/{zone}/dns_records?name={}", enc(host)), None).await?;
        Ok(r.as_array()
            .map(|a| a.iter().filter(|x| text(x, "name") == host).map(|x| Record { id: text(x, "id"), kind: text(x, "type"), content: text(x, "content"), comment: text(x, "comment") }).collect())
            .unwrap_or_default())
    }

    fn cname_for(host: &str, tunnel_id: &str, comment: &str) -> Value {
        json!({ "type": "CNAME", "name": host, "content": tunnel_target(tunnel_id), "proxied": true, "ttl": 1, "comment": comment })
    }

    fn cname(host: &str, tunnel_id: &str) -> Value {
        Self::cname_for(host, tunnel_id, "Made by ckanban for phone access")
    }

    /// The share address's record: made (`id` None) or pointed at this tunnel again. Its id.
    pub async fn share_cname(&self, zone: &str, id: Option<&str>, host: &str, tunnel_id: &str) -> Result<String, ApiError> {
        let body = Some(Self::cname_for(host, tunnel_id, SHARE_COMMENT));
        match id {
            Some(id) => self.call("PUT", &format!("/zones/{zone}/dns_records/{id}"), body).await.map(|_| id.to_string()),
            None => Ok(text(&self.call("POST", &format!("/zones/{zone}/dns_records"), body).await?, "id")),
        }
    }

    pub async fn create_cname(&self, zone: &str, host: &str, tunnel_id: &str) -> Result<String, ApiError> {
        let r = self.call("POST", &format!("/zones/{zone}/dns_records"), Some(Self::cname(host, tunnel_id))).await?;
        Ok(text(&r, "id"))
    }

    pub async fn update_cname(&self, zone: &str, id: &str, host: &str, tunnel_id: &str) -> Result<(), ApiError> {
        self.call("PUT", &format!("/zones/{zone}/dns_records/{id}"), Some(Self::cname(host, tunnel_id))).await.map(|_| ())
    }

    pub async fn delete_record(&self, zone: &str, id: &str) -> Result<(), ApiError> {
        gone_ok(self.call("DELETE", &format!("/zones/{zone}/dns_records/{id}"), None).await)
    }

    fn policy(host: &str, emails: &[String]) -> Value {
        let include: Vec<Value> = emails.iter().map(|e| json!({ "email": { "email": e } })).collect();
        json!({ "name": format!("ckanban {host}: allowed emails"), "decision": "allow", "include": include })
    }

    /// A reusable allow policy for these emails (one-time PIN email login works on the free plan).
    pub async fn create_policy(&self, account: &str, host: &str, emails: &[String]) -> Result<String, ApiError> {
        let r = self.call("POST", &format!("/accounts/{account}/access/policies"), Some(Self::policy(host, emails))).await?;
        Ok(text(&r, "id"))
    }

    pub async fn update_policy(&self, account: &str, id: &str, host: &str, emails: &[String]) -> Result<(), ApiError> {
        self.call("PUT", &format!("/accounts/{account}/access/policies/{id}"), Some(Self::policy(host, emails))).await.map(|_| ())
    }

    pub async fn delete_policy(&self, account: &str, id: &str) -> Result<(), ApiError> {
        gone_ok(self.call("DELETE", &format!("/accounts/{account}/access/policies/{id}"), None).await)
    }

    fn app(host: &str, policy_id: &str) -> Value {
        json!({
            "name": format!("ckanban board ({host})"),
            "domain": host,
            "type": "self_hosted",
            "session_duration": "24h",
            "app_launcher_visible": false,
            "policies": [{ "id": policy_id, "precedence": 1 }]
        })
    }

    /// The login rule for `host`: (app id, AUD tag).
    pub async fn create_app(&self, account: &str, host: &str, policy_id: &str) -> Result<(String, String), ApiError> {
        let r = self.call("POST", &format!("/accounts/{account}/access/apps"), Some(Self::app(host, policy_id))).await?;
        Ok((text(&r, "id"), text(&r, "aud")))
    }

    /// The login rule as it is now (its AUD tag), None when it is gone; puts the board's domain and policy back on it.
    pub async fn refresh_app(&self, account: &str, id: &str, host: &str, policy_id: &str) -> Result<Option<String>, ApiError> {
        match self.call("PUT", &format!("/accounts/{account}/access/apps/{id}"), Some(Self::app(host, policy_id))).await {
            Ok(r) => Ok(Some(text(&r, "aud"))),
            Err(e) if e.not_found() => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn delete_app(&self, account: &str, id: &str) -> Result<(), ApiError> {
        gone_ok(self.call("DELETE", &format!("/accounts/{account}/access/apps/{id}"), None).await)
    }

    /// The paths agents use with their own key (`crate::cf_gate` checks the key there): the MCP endpoint itself
    /// (Streamable HTTP posts to it) and anything under it. Cloudflare patterns have no implicit wildcard, so both.
    pub fn mcp_paths(host: &str) -> [String; 2] {
        [format!("{host}/mcp"), format!("{host}/mcp/*")]
    }

    fn mcp_policy(host: &str) -> Value {
        json!({ "name": format!("ckanban {host}: agents with a key (/mcp)"), "decision": "bypass", "include": [{ "everyone": {} }] })
    }

    /// A reusable bypass policy for the `/mcp` app: Cloudflare lets those requests through without the email login,
    /// and the board's own gate asks for the agent's key instead.
    pub async fn create_mcp_policy(&self, account: &str, host: &str) -> Result<String, ApiError> {
        let r = self.call("POST", &format!("/accounts/{account}/access/policies"), Some(Self::mcp_policy(host))).await?;
        Ok(text(&r, "id"))
    }

    /// Puts the bypass policy back as the board made it; None when it is gone.
    pub async fn refresh_mcp_policy(&self, account: &str, id: &str, host: &str) -> Result<Option<()>, ApiError> {
        match self.call("PUT", &format!("/accounts/{account}/access/policies/{id}"), Some(Self::mcp_policy(host))).await {
            Ok(_) => Ok(Some(())),
            Err(e) if e.not_found() => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The second Access app, on `<host>/mcp` and `<host>/mcp/*` only (a more specific path wins over the board's
    /// app on the whole host). `domain` and `destinations` say the same: the live API (checked 11 Dec 2026 with a
    /// read) mirrors one into the other.
    fn mcp_app(host: &str, policy_id: &str) -> Value {
        let paths = Self::mcp_paths(host);
        let destinations: Vec<Value> = paths.iter().map(|u| json!({ "type": "public", "uri": u })).collect();
        json!({
            "name": format!("ckanban agents ({host}/mcp)"),
            "domain": paths[0],
            "destinations": destinations,
            "type": "self_hosted",
            "session_duration": "24h",
            "app_launcher_visible": false,
            "policies": [{ "id": policy_id, "precedence": 1 }]
        })
    }

    /// The `/mcp` bypass app: its id.
    pub async fn create_mcp_app(&self, account: &str, host: &str, policy_id: &str) -> Result<String, ApiError> {
        let r = self.call("POST", &format!("/accounts/{account}/access/apps"), Some(Self::mcp_app(host, policy_id))).await?;
        let id = text(&r, "id");
        if id.is_empty() {
            return Err(ApiError { status: 502, message: "Cloudflare made the /mcp rule but sent no id".into() });
        }
        Ok(id)
    }

    /// Puts the board's paths and bypass policy back on the `/mcp` app; None when it is gone.
    pub async fn refresh_mcp_app(&self, account: &str, id: &str, host: &str, policy_id: &str) -> Result<Option<()>, ApiError> {
        match self.call("PUT", &format!("/accounts/{account}/access/apps/{id}"), Some(Self::mcp_app(host, policy_id))).await {
            Ok(_) => Ok(Some(())),
            Err(e) if e.not_found() => Ok(None),
            Err(e) => Err(e),
        }
    }
}

fn gone_ok(r: Result<Value, ApiError>) -> Result<(), ApiError> {
    match r {
        Ok(_) => Ok(()),
        Err(e) if e.not_found() => Ok(()),
        Err(e) => Err(e),
    }
}

/// The pre-filled "Create API token" page: the fewest permissions the setup needs. Account: Access apps and policies
/// (edit), Access organizations (read: the team's address), Cloudflare Tunnel (edit); zone: DNS (edit), Zone (read:
/// find the domain). Keys checked on the real page on 7 Dec 2026 (`argotunnel` is Cloudflare Tunnel).
pub fn key_page_url() -> String {
    let keys = json!([
        { "key": "access", "type": "edit" },
        { "key": "access_acct", "type": "read" },
        { "key": "argotunnel", "type": "edit" },
        { "key": "dns", "type": "edit" },
        { "key": "zone", "type": "read" }
    ]);
    format!("https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys={}&accountId=*&zoneId=all&name={}", enc(&keys.to_string()), "ckanban-phone-access")
}

#[cfg(test)]
mod tests {
    #[test]
    fn api_override_only_loopback() {
        assert_eq!(super::api_base(Some("http://127.0.0.1:4100/client/v4")), "http://127.0.0.1:4100/client/v4");
        assert_eq!(super::api_base(Some("https://evil.example/client/v4")), super::API_BASE);
        assert_eq!(super::api_base(Some("http://127.0.0.1:80@evil.example/")), super::API_BASE);
        assert_eq!(super::api_base(None), super::API_BASE);
    }

    use super::*;

    #[test]
    fn envelope_reads_result_and_errors() {
        assert_eq!(envelope(200, r#"{"success":true,"result":{"a":1}}"#), Ok(json!({"a":1})));
        assert_eq!(envelope(403, r#"{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}"#).unwrap_err(), ApiError { status: 403, message: "Authentication error".into() });
        assert_eq!(envelope(500, "oops").unwrap_err().message, "Cloudflare answered 500");
        assert_eq!(envelope(200, r#"{"success":false,"errors":[]}"#).unwrap_err().status, 502);
    }

    #[test]
    fn key_page_url_is_prefilled() {
        let u = key_page_url();
        assert!(u.starts_with("https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D"), "{u}");
        assert!(u.contains("argotunnel") && u.ends_with("&accountId=*&zoneId=all&name=ckanban-phone-access"));
    }

    #[test]
    fn mcp_bypass_covers_only_the_mcp_paths() {
        let p = Cloudflare::mcp_policy("leo.ckanban.dev");
        assert_eq!((p["decision"].clone(), p["include"].clone()), (json!("bypass"), json!([{"everyone": {}}])));
        let a = Cloudflare::mcp_app("leo.ckanban.dev", "pol9");
        assert_eq!(a["domain"], json!("leo.ckanban.dev/mcp"));
        assert_eq!(a["destinations"], json!([{"type": "public", "uri": "leo.ckanban.dev/mcp"}, {"type": "public", "uri": "leo.ckanban.dev/mcp/*"}]));
        assert_eq!((a["type"].clone(), a["app_launcher_visible"].clone()), (json!("self_hosted"), json!(false)));
        assert_eq!(a["policies"], json!([{"id": "pol9", "precedence": 1}]));
    }
}
