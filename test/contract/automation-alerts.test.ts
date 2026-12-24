// Outside-in contract: the user hears when an automation breaks. It found something but its ticket could not be made:
// one urgent alert at once. Its check itself keeps failing: one ordinary notice after 3 failures in a row over at least
// 30 minutes; the same when it can't check at all (signed out, script changed). The last failure stays readable after a good check, and no saved key is ever in what is kept or sent.
// See contracts/api.md (Automations, Alerts) and data-files.md.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, FAKE_CLAUDE, until } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const SLUG = "auto";
const P = `/api/profiles/${SLUG}`;
const SCRIPT = "#!/bin/bash\ncat items.jsonl\n";
const KEY = "s3cret-value-9b1d77";

/** Stands in for "Ask your teammate first", by the item's title: BAD gives an unreadable answer, SKIP no ticket, any
 * other a ticket. Everything else goes to the usual fake. */
const STUB = `#!/bin/bash
case " $* " in *" --output-format json "*)
  t="$* $(cat)"
  case "$t" in
    *BAD*) r='no idea';;
    *SKIP*) r='{\\"create\\": false, \\"title\\": \\"x\\", \\"summary\\": \\"no\\"}';;
    *) r='{\\"create\\": true, \\"title\\": \\"x\\", \\"summary\\": \\"yes\\"}';;
  esac
  printf '%s\\n' "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$r\\",\\"total_cost_usd\\":0.001,\\"session_id\\":\\"side\\"}"
  exit 0;;
esac
exec bun "${FAKE_CLAUDE}" "$@"
`;
const bin = mkdtempSync(join(tmpdir(), "ckanban-alerts-"));

beforeAll(async () => {
  const stub = join(bin, "claude.sh");
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true), env: { CKANBAN_CLAUDE_BIN: stub } });
  expect((await d.api("POST", "/api/profiles", { name: "Auto", path: d.project })).status).toBe(201);
  mkdirSync(tickets(), { recursive: true });
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(bin, { recursive: true, force: true });
}, 30_000);

const asUser = (method: string, path: string, body?: unknown) => phone(d, method, path, body);
const file = (id: string, ext: string) => join(d.home, "profiles", SLUG, "loops", `${id}${ext}`);
const tickets = () => join(d.home, "profiles", SLUG, "tickets");
const items = (...ids: string[]) => writeFileSync(join(d.project, "items.jsonl"), ids.map((id) => `${JSON.stringify({ id, title: `Item ${id}` })}\n`).join(""));
const view = async (id: string) => (await d.api("GET", `${P}/loops`)).data.find((l: any) => l.id === id);
const check = async (id: string) => (await asUser("POST", `${P}/loops/${id}/check`, {})).data;
const alerts = async () => (await d.api("GET", "/api/messages/alerts")).data;
/** The alerts and ordinary messages about this automation, oldest first (sent in the background). */
const told = () => {
  try {
    return JSON.parse(readFileSync(join(d.home, "messages.json"), "utf8")).messages.filter((m: any) => m.automation) as any[];
  } catch {
    return [];
  }
};

/** An automation past its first check (which makes no tickets). */
async function automation(name: string, extra: object = {}) {
  items();
  const made = await asUser("POST", `${P}/loops`, { name, script: SCRIPT, everyMinutes: 60, ...extra });
  expect(made.status).toBe(201);
  await until(async () => (await view(made.data.id))?.lastCheckedAt, 20_000, "the first check");
  return made.data.id as string;
}

test("found something but its ticket can't be made: one alert at once, and the reason stays after a quiet check", async () => {
  const id = await automation("Shop orders");
  chmodSync(tickets(), 0o555);
  try {
    items("o1");
    const failed = await check(id);
    expect(failed.lastError).toStartWith("Could not create the ticket: ");
    const card = await until(async () => (await alerts()).waiting[0], 5_000, "the alert");
    expect(card).toMatchObject({ tickets: 0, ticketId: null, automation: { board: SLUG, boardName: "Auto", loopId: id, name: "Shop orders" } });
    expect(card.oneLine).toStartWith("Automation \"Shop orders\" found something, but its ticket could not be made: ");

    // Failing again, then a quiet check, then failing on something else: still the one alert.
    await check(id);
    items();
    const quiet = await check(id);
    expect(quiet.lastError).toBeNull();
    expect(quiet.lastFailure).toEqual({ at: expect.any(String), error: failed.lastError });
    items("o2");
    await check(id);
    await Bun.sleep(300);
    expect(told()).toHaveLength(1);
    expect((await alerts()).open).toBe(1);
    // The rows of the list carry it too.
    const row = (await d.api("GET", `${P}/loops?offset=0&listOnly=1`)).data.rows.find((l: any) => l.id === id);
    expect(row.lastFailure.error).toBe(failed.lastError);
  } finally {
    chmodSync(tickets(), 0o755);
  }
  // A ticket is made again: the alert is over, and the next failure is a new case.
  expect((await check(id)).lastItems[0]).toMatchObject({ id: "o2", state: "new" });
  await until(async () => (await alerts()).open === 0, 5_000, "the alert to end");
  expect((await alerts()).handled[0]).toMatchObject({ how: "stopped" });
  chmodSync(tickets(), 0o555);
  try {
    items("o3");
    await check(id);
    await until(() => told().length === 2, 5_000, "a second alert");
    // Saving the automation ends the case too.
    expect((await asUser("PATCH", `${P}/loops/${id}`, { name: "Shop orders 2" })).status).toBe(200);
    await until(async () => (await alerts()).open === 0, 5_000, "the alert to end");
    await check(id);
    await until(() => told().length === 3, 5_000, "a third alert");
  } finally {
    chmodSync(tickets(), 0o755);
  }
  expect((await asUser("DELETE", `${P}/loops/${id}`)).status).toBe(204);
  await until(async () => (await alerts()).open === 0, 5_000, "the alert to end with its automation");
}, 90_000);

test("a check that keeps failing: one ordinary notice after 3 in a row over 30 minutes, with the key masked everywhere", async () => {
  const pass = await asUser("POST", "/api/passes", { kind: "key", name: "Shop", envName: "SHOP_KEY", secret: KEY });
  expect(pass.status).toBe(201);
  const before = told().length;
  const id = await automation("Prices", { passes: [pass.data.id], script: `#!/bin/bash\n[ -f broken ] && { echo "refused for $SHOP_KEY" >&2; exit 1; }\ntrue\n` });
  writeFileSync(join(d.project, "broken"), "");
  const failed = await check(id);
  expect(failed.lastError).toBe("The check failed (exit 1): refused for ***");
  await check(id);
  await check(id);
  await Bun.sleep(300);
  // Three in a row, but within seconds: nobody is told.
  expect(told()).toHaveLength(before);
  const state = JSON.parse(readFileSync(file(id, ".state.json"), "utf8"));
  state.checkFails.since = new Date(Date.now() - 31 * 60_000).toISOString();
  writeFileSync(file(id, ".state.json"), JSON.stringify(state));
  await check(id);
  await until(() => told().length === before + 1, 5_000, "the notice");
  await check(id);
  await Bun.sleep(300);
  expect(told()).toHaveLength(before + 1);
  const m = told().at(-1);
  expect(m).toMatchObject({ level: "message", automation: { board: SLUG, loopId: id } });
  expect(m.text).toContain("refused for ***");
  expect((await alerts()).open).toBe(0);
  for (const f of [file(id, ".json"), file(id, ".state.json"), join(d.home, "messages.json")]) expect(readFileSync(f, "utf8")).not.toContain(KEY);
}, 60_000);

test("a file from before these fields loads, runs and lists as before", async () => {
  const id = await automation("Old one");
  const l = JSON.parse(readFileSync(file(id, ".json"), "utf8"));
  const s = JSON.parse(readFileSync(file(id, ".state.json"), "utf8"));
  for (const k of ["lastFailure"]) delete l[k];
  for (const k of ["checkFails", "ticketAlertAt"]) delete s[k];
  writeFileSync(file(id, ".json"), JSON.stringify(l));
  writeFileSync(file(id, ".state.json"), JSON.stringify(s));
  expect(await view(id)).toMatchObject({ name: "Old one", state: "ok", lastError: null });
  items("x1");
  expect((await check(id)).lastItems[0]).toMatchObject({ id: "x1", state: "new" });
}, 60_000);

const ASK = { askClaude: { on: true, prompt: "x" } };
const toldBy = (id: string) => told().filter((m) => m.automation.loopId === id);
const settle = () => Bun.sleep(300);

test("one item that keeps failing: one alert over 6 checks, also when each check makes a ticket", async () => {
  const id = await automation("Beside good", ASK);
  for (let i = 1; i <= 6; i++) {
    items(`good${i}`, "BAD");
    expect((await check(id)).lastError).toBe("The answer about the item couldn't be read");
    await settle();
  }
  expect(toldBy(id)).toHaveLength(1);
  expect(toldBy(id)[0].endedAt).toBeUndefined();
}, 60_000);

test("one item that keeps failing: one alert over 6 checks, also beside skipped items and when a check doesn't reach it", async () => {
  const id = await automation("Beside skipped", ASK);
  for (let i = 1; i <= 6; i++) {
    // Every second check has more new items than are looked at in one check (20), so the bad one isn't reached.
    const n = i % 2 ? 1 : 20;
    items(...Array.from({ length: n }, (_, k) => `SKIP${i}-${k}`), "BAD");
    const l = await check(id);
    if (n === 20) expect(l.lastError).toBeNull();
    else expect(l.lastError).toBe("The answer about the item couldn't be read");
    await settle();
  }
  expect(toldBy(id)).toHaveLength(1);
  expect(toldBy(id)[0].endedAt).toBeUndefined();
}, 90_000);

test("a check that looked at everything and only skipped ends the alert, and the next failure is told", async () => {
  const id = await automation("Recovers", ASK);
  items("BAD1");
  for (let i = 0; i < 2; i++) await check(id);
  await until(() => toldBy(id).length === 1, 5_000, "the alert");
  items("SKIP1");
  expect((await check(id)).lastItems[0].state).toBe("skipped");
  await until(() => toldBy(id)[0].endedAt, 5_000, "the alert to end");
  items("BAD2");
  for (let i = 0; i < 3; i++) await check(id);
  await until(() => toldBy(id).length === 2, 5_000, "the second alert");
  await settle();
  expect(toldBy(id)).toHaveLength(2);
}, 60_000);

test("a script that prints a refusal instead of JSON: no part of the key in the error, the file or the notice", async () => {
  const long = "made-up-key-QWERTYUIOPASDFGHJKLZXCVBNM1234567890";
  const pass = await asUser("POST", "/api/passes", { kind: "key", name: "Long", envName: "LONG_KEY", secret: long });
  expect(pass.status).toBe(201);
  const id = await automation("Refused", { passes: [pass.data.id], script: `[ -f refused ] && echo "The service refused this request, it does not know the key $LONG_KEY"\ntrue\n` });
  writeFileSync(join(d.project, "refused"), "");
  expect((await check(id)).lastError).toEndWith("it does not know the key ***");
  await check(id);
  const state = JSON.parse(readFileSync(file(id, ".state.json"), "utf8"));
  state.checkFails.since = new Date(Date.now() - 31 * 60_000).toISOString();
  writeFileSync(file(id, ".state.json"), JSON.stringify(state));
  await check(id);
  await until(() => toldBy(id).length === 1, 5_000, "the notice");
  expect(toldBy(id)[0].text).toContain("the key ***");
  for (const f of [file(id, ".json"), file(id, ".state.json"), join(d.home, "messages.json")]) expect(readFileSync(f, "utf8")).not.toContain("made-up-key");
}, 60_000);

// ---- An automation that can't check at all: its connection is signed out or removed, or its script was changed ----

const passesFile = (x: Daemon) => join(x.home, "automation-passes.json");
/** What a refused sign-in leaves (`mark_needs_reconnect`), and what signing in again puts back. */
const passStatus = (x: Daemon, passId: string, status: string) => {
  const f = JSON.parse(readFileSync(passesFile(x), "utf8"));
  f.passes.find((p: any) => p.id === passId).status = status;
  writeFileSync(passesFile(x), `${JSON.stringify(f, null, 2)}\n`);
};
const readState = (id: string) => JSON.parse(readFileSync(file(id, ".state.json"), "utf8"));
const readLoop = (id: string) => JSON.parse(readFileSync(file(id, ".json"), "utf8"));
/** As if these minutes had passed. */
const pass = (id: string, minutes: number) => {
  const back = (t: string | null | undefined) => t && new Date(Date.parse(t) - minutes * 60_000).toISOString();
  const [l, s] = [readLoop(id), readState(id)];
  l.lastCheckedAt = back(l.lastCheckedAt);
  s.backoffUntil = back(s.backoffUntil) ?? null;
  if (s.checkFails) s.checkFails.since = back(s.checkFails.since);
  writeFileSync(file(id, ".json"), JSON.stringify(l));
  writeFileSync(file(id, ".state.json"), JSON.stringify(s));
};
const connection = async (name: string) => {
  const p = await asUser("POST", "/api/passes", { kind: "key", name, envName: `${name.toUpperCase().replaceAll(" ", "_")}_KEY`, secret: `made-up-${name}-12345678` });
  expect(p.status).toBe(201);
  return p.data.id as string;
};
/** Stopped since now: silent for 30 minutes however often the board looks, then one notice, and never a second. */
async function toldOnce(id: string, error: string) {
  const [l, s] = [readLoop(id), readState(id)];
  for (const minutes of [0, 15, 14]) {
    pass(id, minutes);
    for (let i = 0; i < 4; i++) await check(id);
  }
  await settle();
  expect(toldBy(id)).toHaveLength(0);
  pass(id, 1);
  await check(id);
  await until(() => toldBy(id).length === 1, 5_000, "the notice");
  for (const minutes of [10, 15, 600]) {
    pass(id, minutes);
    await check(id);
  }
  await settle();
  expect(toldBy(id)).toHaveLength(1);
  expect(toldBy(id)[0]).toMatchObject({ level: "message", automation: { board: SLUG, loopId: id } });
  expect(toldBy(id)[0].text).toEndWith(`Its last 3 checks failed. The last error: ${error}`);
  // Nothing was checked: no new "checked" time, no wait and no found items.
  const after = readLoop(id);
  expect(Date.parse(l.lastCheckedAt) - Date.parse(after.lastCheckedAt)).toBe(655 * 60_000);
  expect(after.lastFailure).toEqual(l.lastFailure);
  const { checkFails: _, ...rest } = readState(id);
  const { checkFails: __, ...before } = s;
  expect(rest).toEqual(before);
}

test("a signed-out connection: one notice after 30 minutes, never a second", async () => {
  const key = await connection("Shop mail");
  const id = await automation("Mail", { passes: [key] });
  passStatus(d, key, "needs_reconnect");
  expect((await view(id)).state).toBe("needs_connection");
  await toldOnce(id, "Shop mail needs to be connected again (Connections).");
  // Signed in again: a good check ends the row, so the next sign-out is told anew.
  passStatus(d, key, "connected");
  expect(await check(id)).toMatchObject({ state: "ok", lastError: null });
  expect(readState(id).checkFails).toBeNull();
}, 60_000);

test("a removed connection is told the same way", async () => {
  const key = await connection("Old desk");
  const id = await automation("Desk", { passes: [key] });
  const f = JSON.parse(readFileSync(passesFile(d), "utf8"));
  writeFileSync(passesFile(d), `${JSON.stringify({ ...f, passes: f.passes.filter((p: any) => p.id !== key) }, null, 2)}\n`);
  await toldOnce(id, "One of its connections was removed. Pick it again or connect it in Connections.");
}, 60_000);

test("a script changed outside the board is told the same way", async () => {
  const id = await automation("Stock");
  writeFileSync(file(id, ".sh"), "#!/bin/bash\necho changed\n");
  await toldOnce(id, "Script changed, review it: it doesn't run until you save it again.");
}, 60_000);

test("signed in again within 30 minutes: nobody is told; paused or not supported: silent", async () => {
  const key = await connection("Short one");
  const id = await automation("Short", { passes: [key] });
  passStatus(d, key, "needs_reconnect");
  await check(id);
  pass(id, 15);
  await check(id);
  expect(readState(id).checkFails).toMatchObject({ count: 2, told: false });
  passStatus(d, key, "connected");
  pass(id, 14);
  await check(id);
  expect(readState(id).checkFails).toBeNull();
  await settle();
  expect(toldBy(id)).toHaveLength(0);

  expect((await asUser("PATCH", `${P}/loops/${id}`, { enabled: false })).status).toBe(200);
  passStatus(d, key, "needs_reconnect");
  await check(id);
  expect(readState(id).checkFails ?? null).toBeNull();
  const newer = await automation("From a newer one");
  writeFileSync(file(newer, ".json"), JSON.stringify({ ...readLoop(newer), version: 99 }));
  await check(newer);
  expect(readState(newer).checkFails ?? null).toBeNull();
}, 60_000);

test("a real refusal counts as the first of the three", async () => {
  const key = await connection("Refuses");
  const id = await automation("Refusing", { passes: [key], everyMinutes: 15, script: "[ -f refuse ] && exit 1\ntrue\n" });
  writeFileSync(join(d.project, "refuse"), "");
  await check(id);
  expect(readState(id).checkFails).toMatchObject({ count: 1 });
  passStatus(d, key, "needs_reconnect");
  for (let i = 0; i < 3; i++) await check(id);
  expect(readState(id).checkFails.count).toBe(1);
  pass(id, 15);
  await check(id);
  pass(id, 15);
  await check(id);
  await until(() => toldBy(id).length === 1, 5_000, "the notice");
  expect(toldBy(id)[0].text).toContain("Its last 3 checks failed. The last error: Refuses needs to be connected again (Connections).");
}, 60_000);

test("the board's own timer: it counts by itself, and the check after signing in isn't delayed", async () => {
  const x = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true), env: { CKANBAN_TICK_MS: "200" } });
  try {
    expect((await x.api("POST", "/api/profiles", { name: "Auto", path: x.project })).status).toBe(201);
    const p = await phone(x, "POST", "/api/passes", { kind: "key", name: "Clock", envName: "CLOCK_KEY", secret: "made-up-clock-1234" });
    const made = await phone(x, "POST", `${P}/loops`, { name: "Clock", script: SCRIPT.replace("cat items.jsonl", "true"), everyMinutes: 60, passes: [p.data.id] });
    const id = made.data.id;
    const at = (ext: string) => join(x.home, "profiles", SLUG, "loops", `${id}${ext}`);
    const read = (ext: string) => JSON.parse(readFileSync(at(ext), "utf8"));
    await until(() => read(".json").lastCheckedAt, 20_000, "the first check");
    passStatus(x, p.data.id, "needs_reconnect");
    // Not due yet: the timer doesn't count.
    await Bun.sleep(1_000);
    expect(read(".state.json").checkFails ?? null).toBeNull();
    const old = new Date(Date.now() - 61 * 60_000).toISOString();
    writeFileSync(at(".json"), JSON.stringify({ ...read(".json"), lastCheckedAt: old }));
    await until(() => read(".state.json").checkFails?.count === 1, 10_000, "the count");
    await Bun.sleep(1_000);
    expect(read(".state.json").checkFails.count).toBe(1);
    expect(read(".json").lastCheckedAt).toBe(old);
    passStatus(x, p.data.id, "connected");
    await until(() => read(".json").lastCheckedAt !== old, 5_000, "the check right after signing in");
    expect(read(".state.json").checkFails).toBeNull();
  } finally {
    await x.stop();
  }
}, 60_000);
