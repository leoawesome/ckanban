//! `ckanban update` (`update()` in Bun's `src/cli/cli.ts`): the shared update of `crate::self_update` (download the
//! latest release's binary for this Mac's chip, check it against SHA256SUMS, its signature and that it starts, swap it
//! in for this binary), then the daemon's quiet restart. Nothing is replaced unless every check passes. A build from
//! source ("dev") says how to update from source instead. The board's Update now (`POST /api/update`) runs the same
//! steps. `CKANBAN_RELEASES_URL` (tests only) points it at a local stand-in for GitHub's API.

use crate::self_update::{self, Step};

use super::{launchd, out};

pub fn run(version: &str) -> u8 {
    if version == "dev" {
        out("Running from source: use `git pull && bun run build:web && scripts/build-rust.sh && ckanban restart`.");
        return 0;
    }
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let step = |s: Step| {
        if let Step::Downloading(latest) = s {
            out(&format!("Updating v{version} → v{latest}…"));
        }
    };
    let fetched = rt.block_on(async {
        let allow_http = self_update::stand_in_releases();
        let http = self_update::http_client(allow_http);
        self_update::fetch_verified(&http, &self_update::releases_url(), allow_http, version, &step).await
    });
    drop(rt);
    let got = match fetched {
        Ok(Some(got)) => got,
        Ok(None) => {
            out(&format!("Already on the latest version (v{version})."));
            return 0;
        }
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let swapped = self_update::this_exe().and_then(|exe| self_update::swap_in(&exe, &got.bin, &got.version, cfg!(target_os = "macos")));
    if let Err(e) = swapped {
        eprintln!("{e}");
        return 1;
    }
    self_update::record_swap(&crate::settings::data_root(), version, &got.version);
    let latest = got.version;
    let (running, waiting) = if super::LINUX { super::systemd::restart_after_update() } else { launchd::restart_after_update() };
    let tail = match (running, waiting) {
        (false, _) => String::new(),
        (true, Some(n)) if n > 0 => format!(
            " The board restarts as soon as nothing is running ({n} {} active now; new work keeps starting meanwhile); then refresh the board.",
            if n == 1 { "run is" } else { "runs are" }
        ),
        (true, _) => " The board restarts now; refresh it in a moment.".into(),
    };
    out(&format!("Updated to v{latest}.{tail}"));
    0
}
