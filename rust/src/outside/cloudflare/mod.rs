//! Phone access through Cloudflare: `settings` (`cloudflare.json`, read by the gate port and written by the setup),
//! `token` (the Cloudflare Access login check of every request on the gate port, `crate::cf_gate`), `setup` (the steps,
//! status and `/api/remote/cloudflare*` routes, also driven by `ckanban remote cloudflare`), `api` (the Cloudflare API
//! calls) and `connector` (finding, installing and running `cloudflared`).

pub mod api;
pub mod connector;
pub mod settings;
pub mod setup;
pub mod token;
