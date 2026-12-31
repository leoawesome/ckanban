// Outside-in contract: the daemon restart and runs. POST /api/restart waits for a moment with no run active, holding
// nothing (new tickets start meanwhile), then the daemon exits (launchd starts it again; here the test does, on the same
// data folder). Past the quiet wait (6 h; CKANBAN_RESTART_QUIET_MAX_MS shortens it here) it holds new runs until the
// active ones finish. A daemon stopped (SIGTERM)
// while runs are going resumes them after its next start: a work run in the same session, a follow-up wake as a
// follow-up, a main ticket woken again from its saved events. See contracts/api.md (System: /api/restart) and
// contracts/data-files.md (ticket.md, comments.jsonl).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";
import { asUser } from "./user-browser";
import { events, Scripts, scriptDir, startedFeature, running, sessionSaved, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const anchors = new Map<string, string>();
const SLUG = "restart";
// Waits are long: this file starts, stops and starts the daemon again, which is slow when the whole suite runs at once
// (load averages of 30+ seen on a busy Mac). Every wait is on a real condition, so a long deadline costs nothing when
// things go well.
const WAIT = 120_000;

// A completed child can wake its parent after restart. Keep those runs out of the next count.
async function setup(backstop = false) {
  root = mkdtempSync(join(tmpdir(), "ck-contract-restart-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, ...(backstop ? { CKANBAN_RESTART_QUIET_MAX_MS: "2000" } : {}) } });
  expect((await d.api("POST", "/api/profiles", { name: "Restart", path: d.project })).status).toBe(201);
  // Tickets made with partOf are not main tickets: their cut-off work runs resume as work runs.
  anchors.set(SLUG, await startedFeature(d, SLUG));
}

afterEach(async () => {
  anchors.clear();
  slugOf.clear();
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

// The follow-up ticket lives on a second board with its own folder: on one plain folder, runs that edit wait for
// each other (folderWait), and the cut-off work run holds the first one.
const FU = "restart-fu";
const slugOf = new Map<string, string>();
const dir = (id: string) => join(d.home, "profiles", slugOf.get(id) ?? SLUG, "tickets", id);
const meta = (id: string) => parseTicketFile(readFileSync(join(dir(id), "ticket.md"), "utf8")).meta;
const comments = (id: string) => readJsonl(join(dir(id), "comments.jsonl"));

async function create(title: string, body: string, status = "ready", main = false, slug = SLUG): Promise<any> {
  const partOf = main ? {} : { partOf: anchors.get(slug) };
  if (!main) expect(partOf.partOf).toBeTruthy();
  const r = await d.api("POST", `/api/profiles/${slug}/tickets`, { title, body, status, mode: "auto", ...partOf });
  slugOf.set(r.data.id, slug);
  expect(r.status).toBe(201);
  expect(r.data.main ?? false).toBe(main);
  return r.data;
}

// A second board with its own folder: on one plain folder, runs that edit wait for each other (folderWait), which
// would hold a new ticket for a reason other than the restart.
const QB = "restart-q";
async function quietBoard(): Promise<void> {
  const qDir = join(root, "q-project");
  mkdirSync(qDir);
  expect((await d.api("POST", "/api/profiles", { name: QB, path: qDir })).status).toBe(201);
  anchors.set(QB, await startedFeature(d, QB));
  // An anchor shows as settled a moment before the board is done with its run's end, which a restart still counts.
  await until(async () => (await d.api("GET", "/api/restart")).data.waiting === 0, WAIT, "the anchors' runs to end (waiting 0)");
}
const NO_RESTART = { pending: false, waiting: expect.any(Number), mode: null, since: null, holdAt: null };
const USER_ONLY = "Restart now is for the user only, from the board in a browser: a board run, a check script or another program can't do it. Ask the user to do it in the board.";

describe("POST /api/restart", () => {
  test("waits for a moment with no run active, holding nothing: a new ticket starts meanwhile; requests merge", async () => {
    await setup();
    await quietBoard();
    const ev = await events(d);
    // Restart now is the user's only (a script or a run gets 403) and nothing changes.
    const now = await d.api("POST", "/api/restart/now", {});
    expect([now.status, now.data]).toEqual([403, { error: USER_ONLY }]);
    expect((await d.api("GET", "/api/restart")).data).toEqual({ ...NO_RESTART, waiting: 0 });

    const gate = s.gate("busy");
    const busy = await create("Busy", `x ${s.set("busy", [{ waitFile: gate.file, summary: "Busy done." }])}`);
    await running(d, SLUG, busy.id, WAIT);
    expect((await d.api("GET", "/api/restart")).data).toEqual({ ...NO_RESTART, waiting: 1 });

    const r = await d.api("POST", "/api/restart", {});
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ running: 1, alreadyPending: false });
    const st = (await d.api("GET", "/api/restart")).data;
    expect(st).toEqual({ pending: false, waiting: 1, mode: "quiet", since: expect.any(String), holdAt: expect.any(String) });
    // Six hours of quiet wait before the backstop.
    expect(Date.parse(st.holdAt) - Date.parse(st.since)).toBe(6 * 3600_000);
    // A second request merges into the first.
    expect((await d.api("POST", "/api/restart", {})).data).toEqual({ running: 1, alreadyPending: true });
    await until(() => ev.all.some((e) => e.type === "restart.updated" && e.mode === "quiet" && e.pending === false && e.waiting === 1), WAIT, "restart.updated");

    // A ticket moved to Ready now starts at once; the restart waits for it too.
    const gate2 = s.gate("fresh");
    const fresh = await create("Fresh", `x ${s.set("fresh", [{ waitFile: gate2.file, summary: "Fresh done." }])}`, "ready", false, QB);
    await running(d, QB, fresh.id, WAIT);
    await until(() => ev.all.some((e) => e.type === "restart.updated" && e.mode === "quiet" && e.waiting === 2), WAIT, "restart.updated waiting 2");

    // The first run ends: the board isn't quiet yet, so no restart.
    gate.release();
    await settled(d, SLUG, busy.id, (x) => x.status === "review", WAIT);
    expect(await Promise.race([d.exited(), Bun.sleep(1_500).then(() => "still running")])).toBe("still running");
    // (Fresh still runs; the anchor's main ticket may be woken by Busy's end too.)
    const mid = (await d.api("GET", "/api/restart")).data;
    expect(mid.mode).toBe("quiet");
    expect(mid.waiting).toBeGreaterThan(0);

    // The last run ends: the daemon exits by itself.
    gate2.release();
    const code = await Promise.race([d.exited(), Bun.sleep(WAIT).then(() => "still running")]);
    expect(code).toBe(0);
    ev.close();
    expect(meta(busy.id)).toMatchObject({ status: "review", outcome: "done" });
    expect(meta(fresh.id)).toMatchObject({ status: "review", outcome: "done" });
    expect(s.runs("fresh")).toHaveLength(1);

    await d.respawn();
    expect((await d.api("GET", "/api/restart")).data).toEqual(NO_RESTART);
  }, 480_000);

  test("backstop: with no quiet moment it holds new work, then exits once the runs end; the next start runs what was held", async () => {
    await setup(true);
    await quietBoard();
    const ev = await events(d);
    const gate = s.gate("busy2");
    const busy = await create("Busy 2", `x ${s.set("busy2", [{ waitFile: gate.file, summary: "Busy 2 done." }])}`);
    await running(d, SLUG, busy.id, WAIT);

    expect((await d.api("POST", "/api/restart", {})).data).toEqual({ running: 1, alreadyPending: false });
    const st = (await d.api("GET", "/api/restart")).data;
    expect(Date.parse(st.holdAt) - Date.parse(st.since)).toBe(2_000);
    await until(async () => (await d.api("GET", "/api/restart")).data.mode === "holding", WAIT, "the backstop");
    expect((await d.api("GET", "/api/restart")).data).toEqual({ pending: true, waiting: 1, mode: "holding", since: st.since, holdAt: st.holdAt });
    await until(() => ev.all.some((e) => e.type === "restart.updated" && e.mode === "holding" && e.pending === true), WAIT, "restart.updated holding");
    // Requests while it holds merge into it.
    expect((await d.api("POST", "/api/restart", {})).data).toEqual({ running: 1, alreadyPending: true });

    // A ticket moved to Ready now waits for the restart.
    const held = await create("Held", `x ${s.set("held", [{ summary: "Held done." }])}`, "ready", false, QB);
    await Bun.sleep(1_000);
    expect(s.runs("held")).toHaveLength(0);
    expect((await view(d, QB, held.id)).running).toBe(false);

    gate.release();
    const code = await Promise.race([d.exited(), Bun.sleep(WAIT).then(() => "still running")]);
    expect(code).toBe(0);
    ev.close();
    expect(meta(busy.id)).toMatchObject({ status: "review", outcome: "done" });

    delete d.env.CKANBAN_RESTART_QUIET_MAX_MS;
    await d.respawn();
    expect((await d.api("GET", "/api/restart")).data).toEqual(NO_RESTART);
    const v = await settled(d, QB, held.id, (x) => x.status === "review", WAIT);
    expect(v.outcome).toBe("done");
    expect(s.runs("held")).toHaveLength(1);
  }, 480_000);
});

describe("runs cut off by a daemon stop resume after the next start", () => {
  test("a work run, a follow-up wake and a main ticket", async () => {
    await setup();
    // A work run (not a main ticket), cut while it works: resumed in the same session.
    const work = await create("Cut work", `x ${s.set("cut", [{ waitFile: join(s.dir, "never") }, { summary: "Finished after restart." }])}`);
    // A follow-up wake cut while it works: continued as a follow-up, the card goes back to Review.
    const fuDir = join(root, "fu-project");
    mkdirSync(fuDir);
    expect((await d.api("POST", "/api/profiles", { name: FU, path: fuDir })).status).toBe(201);
    anchors.set(FU, await startedFeature(d, FU));
    const fu = await create("Cut follow-up", `x ${s.set("fu", [{}, { waitFile: join(s.dir, "never") }, { summary: "Followed up." }])}`, "ready", false, FU);
    // A main ticket cut while it works: woken again from its saved events, never a fresh work run.
    const main = await create("Cut main", `x ${s.set("main", [{ waitFile: join(s.dir, "never") }, { summary: "Main checked." }])}`, "ready", true);

    await settled(d, FU, fu.id, (x) => x.status === "review", WAIT);
    expect((await d.api("POST", `/api/profiles/${FU}/tickets/${fu.id}/follow-up`, { after: "2h", note: "Look again" })).status).toBe(201);
    expect((await d.api("POST", `/api/profiles/${FU}/tickets/${fu.id}/follow-up/now`, {})).status).toBe(202);
    await until(() => s.runs("fu").length === 2, WAIT, "follow-up run");
    await running(d, SLUG, work.id, WAIT);
    await running(d, SLUG, main.id, WAIT);
    await running(d, FU, fu.id, WAIT);
    // "running" means the run was started; on a busy Mac the fake Claude can take seconds more to read its first step.
    // Stop the daemon only once each run has taken it, or the resumed run would take the "wait forever" step instead.
    await until(() => s.runs("cut").length === 1 && s.runs("main").length === 1, WAIT, "the cut runs to take their first step");
    const session = (await view(d, SLUG, work.id)).sessionId;
    // Only a session Claude has saved can be resumed (otherwise the board rightly starts it again under the same id).
    await sessionSaved(d, s.runs("cut")[0].cwd, session, WAIT);

    d.kill("SIGTERM");
    expect(await Promise.race([d.exited(), Bun.sleep(WAIT).then(() => "still running")])).toBe(0);
    // What the stop left: the work run and the main ticket still in progress, the follow-up marked as such.
    expect(meta(work.id).status).toBe("in_progress");
    expect(meta(main.id).status).toBe("in_progress");
    expect(meta(fu.id).followUpRun).toMatchObject({ returnTo: "review" });

    await d.respawn();
    const w = await settled(d, SLUG, work.id, (x) => x.status === "review", WAIT);
    expect(w.outcome).toBe("done");
    expect(w.sessionId).toBe(session);
    expect(comments(work.id).some((c) => c.text === "Interrupted by daemon restart; resuming.")).toBe(true);
    const workRuns = s.runs("cut");
    expect(workRuns).toHaveLength(2);
    expect(workRuns[1].args[workRuns[1].args.indexOf("--resume") + 1]).toBe(session);

    await settled(d, FU, fu.id, (x) => x.status === "review" && s.runs("fu").length === 3, WAIT);
    // The card is back in Review a moment before the end of the run clears its follow-up mark (the board frees the
    // run's devices and checks for a move first), so wait for the mark to go; one that never goes fails here.
    await until(async () => ((await view(d, FU, fu.id)).followUpRun ?? null) === null, WAIT, "the follow-up mark (followUpRun) to clear");
    expect(comments(fu.id).some((c) => c.text === "Follow-up interrupted by daemon restart; resuming.")).toBe(true);

    // Recovery puts the note in the plan's inbox and moves the card to Review; a few seconds later the board wakes the
    // main ticket with that inbox, which empties it. How long the card stays in that first Review depends on the load,
    // so wait for the wake itself and check the note reached the planner in the wake's prompt.
    const NOTE = "The board restarted while your last run was going";
    expect(comments(main.id).some((c) => c.text === "Interrupted by daemon restart; waking it again from its saved events.")).toBe(true);
    const m = await until(async () => {
      const x = await view(d, SLUG, main.id);
      return s.runs("main").length === 2 && !x.running && x.status !== "in_progress" ? x : null;
    }, WAIT, "main ticket woken again and settled");
    expect(m.status).toBe("review");
    const wake = s.runs("main")[1];
    expect(wake.ticket).toBe(`${SLUG}/${main.id}`);
    expect(wake.prompt ?? "").toContain(NOTE);
  }, 600_000);
});

// A stand-in Chrome that stays open as a window without a port, with Chrome's lock on its folder; the browser's own
// start (with a port) exits at once. It closes by itself once this test process is gone.
const WINDOW_CHROME = `#!/bin/sh
for a in "$@"; do
  case "$a" in
    --remote-debugging*) exit 1 ;;
    --user-data-dir=*) dir="\${a#--user-data-dir=}" ;;
  esac
done
ln -sfn "mac-$$" "$dir/SingletonLock"
echo $$ > "$dir/window-pid"
while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done
`;

describe("a sign-in window and the restart", () => {
  test("a killed daemon's window goes on after the next start; an ordinary restart waits until it is over", async () => {
    root = mkdtempSync(join(tmpdir(), "ck-contract-restart-"));
    const chrome = join(root, "window-chrome");
    writeFileSync(chrome, WINDOW_CHROME);
    chmodSync(chrome, 0o755);
    d = await startDaemon({ env: { CKANBAN_CHROME_BIN: chrome } });
    const browser = async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers[0];
    await until(async () => !!(await browser()), WAIT, "the Everyday browser");
    const { id } = await browser();
    const folder = join(d.home, "browsers", id);
    const marker = join(folder, "ckanban-sign-in-window.json");
    expect((await asUser(d.url, "POST", `/api/board-browsers/${id}/sign-in`, { url: "example.com/login" })).status).toBe(200);
    await until(() => existsSync(join(folder, "window-pid")), WAIT, "the window");
    const pid = Number(readFileSync(join(folder, "window-pid"), "utf8"));
    try {
      const { since } = (await browser()).plainWindow;
      expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ site: "example.com" });

      d.kill("SIGKILL");
      await d.exited();
      await d.respawn();
      expect((await browser()).plainWindow).toMatchObject({ since, closing: false });
      process.kill(pid, 0);

      expect((await d.api("POST", "/api/restart", {})).data).toEqual({ running: 1, alreadyPending: false });
      expect(await Promise.race([d.exited(), Bun.sleep(1_500).then(() => "still running")])).toBe("still running");
      expect((await d.api("GET", "/api/restart")).data).toMatchObject({ mode: "quiet", waiting: 1 });

      expect((await asUser(d.url, "POST", `/api/board-browsers/${id}/close`, {})).status).toBe(200);
      expect(await Promise.race([d.exited(), Bun.sleep(WAIT).then(() => "still running")])).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try { process.kill(pid); } catch {}
    }
  }, 300_000);
});
