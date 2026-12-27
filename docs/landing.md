# Landing on main

How a change gets onto `main` and live on Leo's board while the "Temporary workflow: push straight to main" section of [AGENTS.md](../AGENTS.md) is in force. When that section goes, this file goes with it, except "Follow-up fixes" if fixes still land themselves.

## Steps

When only docs changed, `bun run test` finds nothing to run and steps 1 and 5 need nothing more: check that the paths and links you wrote exist, then do steps 2, 4 and 6.

1. **Check:** run `bun run test` once at the end. It selects related UI and script tests, affected Rust packages and server contract tests; shared or unknown areas get smoke checks. Also run `bunx tsc --noEmit` and, for web changes, `bun run build:web`. After a failure, fix it and repeat only the failed checks. Which build to use inside a ticket is in "Checks inside a ticket" in [rust/README.md](../rust/README.md).
2. **Land as one commit:** `git fetch origin`, rebase the ticket branch onto `origin/main`, resolve conflicts yourself (keep both sides' intent), squash the ticket's work into a single conventional commit (`feat: ...` / `fix: ...`), then `git push origin HEAD:main`. If the push is rejected because `main` moved, fetch, rebase, re-check and retry.
   - When a rebase brings in new changes, repeat the same related checks, including after resolving conflicts.
3. **Stop and report** (status `blocked`) only if conflicts or failures can't be resolved safely. Never force-push `main`.
4. **Sync the main checkout** (first entry of `git worktree list`): `git -C <main checkout> pull --ff-only`. If it has uncommitted changes or can't fast-forward, leave it as it is. If that blocks a build you need, set a timed `follow_up`; then check whether your change is already live or a restart is waiting, and only if not, and the folder is clean, sync, build and restart. Never include or remove someone else's edits, and don't ask the user about them.
5. **Restart** (not when only docs changed): `cd <main checkout> && bun run build:web && scripts/build-rust.sh && rust/target/release/ckanban-rs restart`. No `nohup` or `sleep` is needed; the build must come first, since launchd runs `rust/target/release/ckanban-rs dev`. More below.
6. **Result line:** `prUrl` is `null`; the summary includes the pushed commit SHA on `main` and whether the restart is pending, done or skipped (and why).

## The restart

- `scripts/build-rust.sh` makes the light build (cargo profile `local` in `rust/Cargo.toml`: no link-time pass, incremental), signed and put at that same path; a one-line change rebuilds in under a minute. `scripts/build-rust.sh --full` gives the full release settings by hand; landings don't need it.
- The daemon restarts at the first moment no run is active on any board (this one included, so it happens after this run ends). New tickets keep starting meanwhile. Only if the board isn't quiet within 6 hours does it hold new work and restart within 2 minutes; runs cut off then carry on after the restart. So this is safe while other tickets run.
- It prints `Restarting` or `Restart waiting: N runs are active`. If it prints `Restarted.` the daemon couldn't be asked (too old or not answering) and was restarted at once.
- Prefer this to `restart --now`, which cuts off every active run, this one included; if you use it, say which runs were cut off.
- **Something left to do once the new version is live** (a live check): set the `follow_up` tool with `waitsFor: {"restart": true}` and a time a few hours away as the latest moment, then end the run. The board wakes the ticket right after the restart, so never look every few minutes. Write in the note what to try live, and that you then fix what fails yourself and move the ticket to Done. End that run with status `done` and never ask Leo to restart, check or mark it done: a finished ticket that waits for the restart shows nowhere as needing Leo.

## Follow-up fixes

Once a feature is live on `main`, a fix task whose description has a "## Land on main" section lands itself: it cherry-picks only its own commits onto an up-to-date `main` (the feature copy still holds pre-squash commits), lands them with the steps above (one commit, push, restart) and still merges into the feature copy.
