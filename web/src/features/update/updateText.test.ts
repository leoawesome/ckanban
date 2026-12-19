import { expect, test } from "bun:test";
import type { RestartState, UpdateInstall, VersionInfo } from "../../lib/api/types/disk";
import { failReason, restartPill, updateView, waitingText, type UpdateLocal } from "./updateText";

const install = (p: Partial<UpdateInstall> = {}): UpdateInstall => ({
  state: "idle", from: "0.20.0", version: null, error: null, changed: false, startedAt: null, finishedAt: null, ...p,
});
const ver = (p: Partial<VersionInfo> = {}): VersionInfo => ({
  version: "0.20.0", latest: "0.21.0", updateAvailable: true, url: "https://github.com/x/releases/tag/v0.21.0",
  install: install(), justUpdated: null, ...p,
});
const local = (p: Partial<UpdateLocal> = {}): UpdateLocal => ({
  asking: false, restartAsked: false, askError: null, startedHere: false, newHidden: false, doneHidden: false, failHidden: false, ...p,
});
const quiet = (waiting: number): RestartState => ({ pending: false, waiting, mode: "quiet" });
const none: RestartState = { pending: false, waiting: 0, mode: null };

test("a build from source shows no banner", () => {
  expect(updateView(ver({ version: "dev" }), null, none, local())).toBeNull();
  expect(updateView(null, null, none, local())).toBeNull();
});

test("a new version offers Update now until hidden", () => {
  expect(updateView(ver(), null, none, local())).toMatchObject({ kind: "new", latest: "0.21.0", current: "0.20.0" });
  expect(updateView(ver(), null, none, local({ newHidden: true }))).toBeNull();
  expect(updateView(ver({ updateAvailable: false }), null, none, local())).toBeNull();
});

test("downloading, checking and the click itself show progress", () => {
  expect(updateView(ver(), install({ state: "downloading", version: "0.21.0" }), none, local())).toEqual({ kind: "installing", version: "0.21.0" });
  expect(updateView(ver(), install({ state: "checking", version: "0.21.0" }), none, local())).toMatchObject({ kind: "installing" });
  expect(updateView(ver(), null, none, local({ asking: true }))).toEqual({ kind: "installing", version: "0.21.0" });
});

test("installed waits for running work, then restarts", () => {
  const done = install({ state: "installed", version: "0.21.0", changed: true });
  expect(updateView(ver(), done, quiet(2), local())).toEqual({ kind: "waiting", version: "0.21.0", running: 2, phase: "quiet" });
  expect(updateView(ver(), done, quiet(0), local())).toEqual({ kind: "restarting", version: "0.21.0" });
  expect(updateView(ver(), done, quiet(2), local({ restartAsked: true }))).toEqual({ kind: "restarting", version: "0.21.0" });
});

test("installed with nothing running spins only when a restart is really wanted", () => {
  const done = install({ state: "installed", version: "0.21.0", changed: true });
  // The restart request got lost: no spinner that never ends.
  expect(updateView(ver(), done, none, local())).toEqual({ kind: "waiting", version: "0.21.0", running: 0, phase: null });
  expect(waitingText({ running: 0, phase: null })).toBe("Restart the board to start using it.");
  expect(updateView(ver(), done, { pending: true, waiting: 0, mode: "holding" }, local())).toEqual({ kind: "restarting", version: "0.21.0" });
});

test("a board run in a terminal says to restart it yourself", () => {
  const done = install({ state: "installed", version: "0.21.0", changed: true, autoRestart: false });
  expect(updateView(ver(), done, none, local())).toEqual({ kind: "restartYourself", version: "0.21.0" });
  expect(updateView(ver(), done, none, local({ restartAsked: true }))).toEqual({ kind: "restarting", version: "0.21.0" });
});

test("after the restart: You're on vX once", () => {
  const v = ver({ version: "0.21.0", latest: "0.21.0", updateAvailable: false, justUpdated: { from: "0.20.0", to: "0.21.0", at: "t" } });
  expect(updateView(v, null, none, local())).toEqual({ kind: "done", version: "0.21.0" });
  expect(updateView(v, null, none, local({ doneHidden: true }))).toBeNull();
});

test("a failure says why and that nothing changed", () => {
  const f = install({ state: "failed", error: "The download didn't match its checksum. Nothing was changed.", finishedAt: "t" });
  expect(updateView(ver(), f, none, local())).toMatchObject({ kind: "failed", current: "0.20.0" });
  expect(updateView(ver(), f, none, local({ failHidden: true }))).toMatchObject({ kind: "new" });
  expect(updateView(ver(), null, none, local({ askError: "Update now is for the user only." }))).toMatchObject({ kind: "failed" });
  expect(failReason("The download didn't match its checksum. Nothing was changed.")).toBe("The download didn't match its checksum. Nothing was changed.");
  expect(failReason("Update now is for the user only")).toBe("Update now is for the user only. Nothing was changed.");
});

test("up to date is said only after a click here", () => {
  const u = install({ state: "upToDate" });
  expect(updateView(ver({ updateAvailable: false }), u, none, local({ startedHere: true }))).toEqual({ kind: "upToDate", version: "0.20.0" });
  expect(updateView(ver({ updateAvailable: false }), u, none, local())).toBeNull();
});

test("the restart pill says new work keeps going while it waits", () => {
  expect(restartPill(none, false)).toBeNull();
  expect(restartPill(quiet(2), true)?.text).toBe("Update waiting · 2 running");
  expect(restartPill(quiet(1), false)?.text).toBe("Restart waiting · 1 running");
  expect(restartPill(quiet(2), false)?.title).toContain("New tickets can start");
  expect(restartPill({ pending: true, waiting: 3, mode: "holding" }, false)?.text).toBe("New tickets wait · 3 running");
  expect(restartPill({ pending: true, waiting: 3, mode: "holding" }, false)?.title).toContain("New tickets wait");
  // An older daemon without `mode`.
  expect(restartPill({ pending: true, waiting: 1 }, false)?.text).toBe("New tickets wait · 1 running");
});

test("a second tab sees new tickets wait when a quiet restart starts holding", () => {
  const done = install({ state: "installed", version: "0.21.0" });
  for (const waiting of [1, 3]) {
    const before = updateView(ver(), done, quiet(waiting), local());
    const hold = updateView(ver(), done, { pending: true, waiting, mode: "holding" }, local());
    expect(hold).not.toEqual(before);
    expect(hold).toEqual(updateView(ver(), done, { pending: true, waiting }, local()));
    if (hold?.kind !== "waiting" || before?.kind !== "waiting") throw Error("Expected waiting notices");
    expect(waitingText(before)).toContain("New tickets can start");
    expect(waitingText(hold)).toContain("New tickets wait");
    expect(waitingText(hold)).toContain("within 2 minutes");
    expect(waitingText(hold)).not.toContain("can start");
  }
  expect(updateView(ver(), done, { pending: true, waiting: 0 }, local())?.kind).toBe("restarting");
});

test("restart notices agree with the queue and clear after reconnect", () => {
  const installed = install({ state: "installed", version: "0.21.0" });
  for (const state of [quiet(1), { pending: true, waiting: 3, mode: "holding" } as const, { pending: true, waiting: 1 }]) {
    const pill = restartPill(state, false);
    const banner = updateView(ver(), installed, state, local());
    if (banner?.kind !== "waiting") throw Error("Expected waiting notice");
    expect(pill?.title).toContain(waitingText(banner));
    expect(pill?.title).toContain(state.pending ? "New tickets wait" : "New tickets can start");
    expect(pill?.title).toContain(state.waiting === 1 ? "1 job is running" : "3 jobs are running");
    expect(updateView(ver(), installed, state, local({ restartAsked: true }))?.kind).toBe("restarting");
  }
  expect(restartPill({ pending: true, waiting: 0 }, false)?.text).toBe("Restarting");
  expect(restartPill(none, false)).toBeNull();
  expect(updateView(ver({ updateAvailable: false }), null, none, local())).toBeNull();
});
