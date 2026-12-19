// Outside-in contract: schedules (create, list, pause, resume, run history, delete) over HTTP, and the files under
// profiles/<slug>/schedules/. See contracts/api.md and contracts/data-files.md.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { readJsonl } from "./files";
import { asUser } from "./user-browser";

let d: Daemon;
const SLUG = "sched";
const base = `/api/profiles/${SLUG}/schedules`;

// A Chrome a run listed earlier (browsers.json), so a schedule can pick it.
const SEEN = "2026-11-01T10:00:00.000Z";
const CHROMES = {
  browsers: [{ deviceId: "dev-work-1", name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: SEEN, lastSeenAt: SEEN, hint: null }],
  listedAt: SEEN,
  connected: ["dev-work-1"],
};

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home }) => {
      writeFileSync(join(home, "browsers.json"), JSON.stringify(CHROMES, null, 2));
      // Picking the user's own Chrome is allowed (the opt-in), so schedules may pick it.
      // One board browser ("biz"), so a run can give a schedule a board browser pick.
      const biz = {
        id: "biz", name: "Biz", createdAt: SEEN, lastUsedAt: null, lastSite: null, keepRunning: false, signedIn: false,
        startUrl: null, check: null, sites: {}, note: "", sharing: "shared", default: true,
      };
      mkdirSync(join(home, "browsers", "biz"), { recursive: true });
      writeFileSync(join(home, "board-browsers.json"), JSON.stringify({ browsers: [biz], running: {}, ownChrome: true, setup: 1 }, null, 2));
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Sched", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const dir = () => join(d.home, "profiles", SLUG, "schedules");

test("create, list, pause, resume and delete a schedule", async () => {
  const created = await d.api("POST", base, { name: "Nightly", title: "Nightly check {date}", body: "Check things.", cron: "0 3 * * *" });
  expect(created.status).toBe(201);
  const s = created.data;
  expect(s).toMatchObject({
    name: "Nightly", title: "Nightly check {date}", body: "Check things.", cron: "0 3 * * *",
    mode: "auto", enabled: true, skipIfRunning: true, quiet: false, model: null, tags: [], partOf: null, browsers: null,
    lastFiredAt: null, lastError: null,
  });
  expect(typeof s.id).toBe("string");
  expect(Date.parse(s.nextRunAt)).toBeGreaterThan(Date.now());

  // <id>.json holds the schedule; <id>.history.jsonl its edits and fires.
  const file = join(dir(), `${s.id}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved).toMatchObject({ id: s.id, name: "Nightly", cron: "0 3 * * *", enabled: true, createdAt: s.createdAt, updatedAt: s.updatedAt });
  const hist = readJsonl(join(dir(), `${s.id}.history.jsonl`));
  expect(hist.at(-1)).toMatchObject({ kind: "edited", action: "created", fields: [], by: "user" });

  const list = await d.api("GET", base);
  expect(list.status).toBe(200);
  const row = list.data.find((x: any) => x.id === s.id);
  expect(row).toMatchObject({ id: s.id, name: "Nightly", enabled: true, spend7dUsd: 0 });
  expect(Array.isArray(row.quietPerDay)).toBe(true);

  const paused = await d.api("PATCH", `${base}/${s.id}`, { enabled: false });
  expect(paused.status).toBe(200);
  expect(paused.data).toMatchObject({ enabled: false, nextRunAt: null });
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ enabled: false, nextRunAt: null });
  const pausedRow = (await d.api("GET", base)).data.find((x: any) => x.id === s.id);
  expect(pausedRow).toMatchObject({ enabled: false, pausedBy: "user" });
  expect(typeof pausedRow.pausedAt).toBe("string");

  const resumed = await d.api("PATCH", `${base}/${s.id}`, { enabled: true });
  expect(resumed.data.enabled).toBe(true);
  expect(typeof resumed.data.nextRunAt).toBe("string");

  const history = await d.api("GET", `${base}/${s.id}/history`);
  expect(history.status).toBe(200);
  expect(history.data.map((e: any) => e.action).filter(Boolean)).toEqual(expect.arrayContaining(["created", "paused", "resumed"]));

  const del = await d.api("DELETE", `${base}/${s.id}`);
  expect(del.status).toBe(204);
  expect(existsSync(file)).toBe(false);
  expect((await d.api("GET", base)).data.find((x: any) => x.id === s.id)).toBeUndefined();
  expect((await d.api("PATCH", `${base}/${s.id}`, { enabled: false })).status).toBe(404);
});

test("validation errors", async () => {
  const noName = await d.api("POST", base, { title: "t", cron: "0 3 * * *" });
  expect(noName.status).toBe(400);
  expect(noName.data.error).toBe("name is required");
  const badCron = await d.api("POST", base, { name: "n", title: "t", cron: "every day" });
  expect(badCron.status).toBe(400);
  expect(badCron.data.error).toStartWith("invalid cron expression");
  expect((await d.api("GET", "/api/profiles/nope/schedules")).status).toBe(404);
});

test("a schedule's Chrome pick is copied onto every ticket it creates", async () => {
  const pick = [{ kind: "chrome", id: "dev-work-1", note: "posting" }];
  // A board with no browser list may use only the default board browser (Biz): the user's own Chrome is refused, by name.
  const outside = await d.api("POST", base, { name: "Post", title: "Post {date}", body: "Post it.", cron: "0 3 * * *", browsers: pick });
  expect(outside.status).toBe(400);
  expect(outside.data.error).toBe(
    '"Work" isn\'t on the Sched board\'s browser list (it can use: Biz). Change the list in the Browsers window, under Browsers each board uses.',
  );
  // The user puts that Chrome (and Biz) on the board's list: the schedule may pick either.
  expect((await asUser(d.url, "PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "board", id: "biz" }, { kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const created = await d.api("POST", base, { name: "Post", title: "Post {date}", body: "Post it.", cron: "0 3 * * *", browsers: pick });
  expect(created.status).toBe(201);
  expect(created.data.browsers).toEqual(pick);
  const id = created.data.id;
  const file = join(dir(), `${id}.json`);
  expect(JSON.parse(readFileSync(file, "utf8")).browsers).toEqual(pick);

  // A Chrome the board doesn't know, or a bad shape, is refused; nothing changes.
  const unknown = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "chrome", id: "dev-nope" }] });
  expect(unknown.status).toBe(400);
  expect(unknown.data.error).toBe("That Chrome isn't in the Browsers window.");
  expect((await d.api("PATCH", `${base}/${id}`, { browsers: "dev-work-1" })).status).toBe(400);
  expect(JSON.parse(readFileSync(file, "utf8")).browsers).toEqual(pick);

  // A run may set a Chrome pick (the edit is credited to it), and board browser picks too.
  const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Main", status: "backlog" })).data;
  const run = { "x-ckanban-run": `${SLUG}/${t.id}` };
  const byRun = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] }, run);
  expect(byRun.status).toBe(200);
  expect(byRun.data.browsers).toEqual([{ kind: "chrome", id: "dev-work-1" }]);
  const hist = readJsonl(join(dir(), `${id}.history.jsonl`));
  expect(hist.at(-1)).toMatchObject({ kind: "edited", action: "updated", fields: ["browsers"], by: { ticketId: t.id } });
  const board = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "board", id: "biz" }] }, run);
  expect(board.status).toBe(200);
  expect(board.data.browsers).toEqual([{ kind: "board", id: "biz" }]);
  expect(JSON.parse(readFileSync(file, "utf8")).browsers).toEqual([{ kind: "board", id: "biz" }]);
  expect(readJsonl(join(dir(), `${id}.history.jsonl`)).at(-1)).toMatchObject({
    kind: "edited", fields: ["browsers"], by: { ticketId: t.id }, previous: { browsers: "Chrome dev-work-1" },
  });
  // A huddle helper too, and "any board browser".
  const anyPick = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "any" }] }, { ...run, "x-ckanban-huddle-agent": "qa" });
  expect(anyPick.status).toBe(200);
  expect(anyPick.data.browsers).toEqual([{ kind: "any" }]);
  // A board browser the Browsers window doesn't know is refused by name, from a run as from the user; nothing changes.
  for (const h of [run, undefined]) {
    const nope = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "board", id: "nope-browser" }] }, h);
    expect(nope.status).toBe(400);
    expect(nope.data.error).toBe('There is no board browser "nope-browser": the Browsers window lists them.');
  }
  expect(JSON.parse(readFileSync(file, "utf8")).browsers).toEqual([{ kind: "any" }]);
  // A run on another board: the history and pausedBy name its board, and its ticket is found there.
  mkdirSync(join(d.project, "elsewhere"), { recursive: true });
  expect((await d.api("POST", "/api/profiles", { name: "Elsewhere", path: join(d.project, "elsewhere") })).status).toBe(201);
  const far = (await d.api("POST", "/api/profiles/elsewhere/tickets", { title: "Far away", status: "backlog" })).data;
  const farRun = { "x-ckanban-run": `elsewhere/${far.id}` };
  expect((await d.api("PATCH", `${base}/${id}`, { enabled: false }, farRun)).status).toBe(200);
  expect(readJsonl(join(dir(), `${id}.history.jsonl`)).at(-1)).toMatchObject({ action: "paused", by: { ticketId: far.id, board: "elsewhere" } });
  const farHist = (await d.api("GET", `${base}/${id}/history`)).data;
  expect(farHist[0]).toMatchObject({ by: { ticketId: far.id, board: "elsewhere" }, ticket: { id: far.id, title: "Far away" } });
  const row = (await d.api("GET", base)).data.find((x: { id: string }) => x.id === id);
  expect(row.pausedBy).toEqual({ ticketId: far.id, title: "Far away", board: "elsewhere" });
  // A run header naming no known board, or this board, adds none.
  expect((await d.api("PATCH", `${base}/${id}`, { enabled: true }, run)).status).toBe(200);
  expect(readJsonl(join(dir(), `${id}.history.jsonl`)).at(-1).by).toEqual({ ticketId: t.id });
  // Control characters are left out of the id an error repeats.
  const ctl = await d.api("PATCH", `${base}/${id}`, { browsers: [{ kind: "board", id: "bad\nid\u001b" }] }, run);
  expect(ctl.status).toBe(400);
  expect(ctl.data.error).toBe('There is no board browser "badid": the Browsers window lists them.');
  // A schedule that doesn't exist is 404.
  const gone = await d.api("PATCH", `${base}/nosuchsc`, { browsers: [{ kind: "board", id: "biz" }] }, run);
  expect(gone.status).toBe(404);
  expect(gone.data.error).toBe("schedule nosuchsc not found");
  // A run creates a schedule with a board browser.
  const made = await d.api("POST", base, { name: "Biz", title: "Biz {date}", body: "b", cron: "0 4 * * *", browsers: [{ kind: "board", id: "biz" }] }, run);
  expect(made.status).toBe(201);
  expect(made.data.browsers).toEqual([{ kind: "board", id: "biz" }]);
  expect((await d.api("DELETE", `${base}/${made.data.id}`)).status).toBe(204);
  expect((await d.api("PATCH", `${base}/${id}`, { browsers: pick })).status).toBe(200);

  // Run now: the new ticket has the pick as its own (and the old single field in step).
  const fired = await d.api("POST", `${base}/${id}/run`, {});
  expect(fired.status).toBe(200);
  const tid = fired.data.entry.ticketId;
  const ticket = (await d.api("GET", `/api/profiles/${SLUG}/tickets/${tid}`)).data;
  expect(ticket).toMatchObject({ scheduleId: id, browsers: pick, chrome: "dev-work-1" });

  // null clears it: later tickets follow the board's choice again.
  const cleared = await d.api("PATCH", `${base}/${id}`, { browsers: null });
  expect(cleared.data.browsers).toBeNull();
  expect((await d.api("PATCH", `${base}/${id}`, { browsers: [] })).data.browsers).toBeNull();
});
