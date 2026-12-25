// Outside-in contract: the address shared tickets are at, on the board's own Cloudflare tunnel (contracts/api.md
// "Sharing a ticket", data-files.md `shares.json`). The tunnel's list is written whole each time: the board's own name
// always first, the share address only while it is open, and a record the board didn't make is never touched.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { until } from "./daemon";
import { call, Colleague, comesIn, HOST, parseLink, readShares, restart, setUp, SHARE_HOST, share, type ShareBoard, shareBoard, sharesFile, T, ticket, user } from "./share";

let b: ShareBoard;
let id: string;
const own = () => ({ hostname: HOST, service: `http://127.0.0.1:${b.d.cfPort}` });
const second = (hostname = SHARE_HOST) => ({ hostname, service: `http://127.0.0.1:${b.d.sharePort}` });
const NONE = { service: "http_status:404" };
const list = () => b.cf.lists.at(-1);
const names = () => b.cf.records.map((r) => r.name).sort();
const all = async () => (await user(b, "GET", "/api/shares")).data;
const listens = async () => call(b.d, "GET", "/robots.txt").then((r) => r.headers["x-ckanban-listener"] === "share", () => false);
const make = (x = id) => user(b, "POST", `${T(b, x)}/share`, { ownerName: "Leo", ask: false });

beforeAll(async () => {
  b = await shareBoard("Address", { setup: false });
  id = await ticket(b, "Shared");
}, 60_000);
afterAll(() => b?.stop(), 30_000);

test("without a web address nothing can be shared; with one, the port stays closed until something is", async () => {
  expect((await all()).address).toEqual({ state: "none", hostname: null });
  const r = await make();
  expect([r.status, r.data.code]).toEqual([409, "no-address"]);
  expect((await user(b, "POST", "/api/shares/address", { hostname: "x.contract.dev" })).data.code).toBe("no-address");
  await setUp(b.d);
  expect((await all()).address).toEqual({ state: "ready", hostname: SHARE_HOST });
  expect(list()).toEqual([own(), NONE]);
  expect(await listens()).toBe(false);
}, 60_000);

/** Another program on this Mac that has the share port. */
const intruder = async () => {
  const s = createServer((_, r) => void r.end("private dev server"));
  await new Promise<void>((ok) => s.listen(b.d.sharePort, "127.0.0.1", () => ok()));
  return () => new Promise<void>((ok) => (s.close(() => ok()), s.closeAllConnections()));
};

test("another program has the share port: nothing is shared and Cloudflare isn't asked", async () => {
  const gone = await intruder();
  try {
    const before = [b.cf.calls.length, b.cf.lists.length];
    const r = await make();
    expect([r.status, r.data.code]).toEqual([409, "port"]);
    expect(r.data.error).toContain(`Another program on this computer uses port ${b.d.sharePort}`);
    expect((await all()).shares).toEqual([]);
    // Neither does the regular look a moment later.
    await Bun.sleep(3000);
    expect([b.cf.calls.length, b.cf.lists.length]).toEqual(before);
  } finally {
    await gone();
  }
}, 60_000);

test("a record the board didn't make is left alone; Cloudflare failing shares nothing; another name can be chosen", async () => {
  b.cf.records.push({ id: "theirs", name: SHARE_HOST, type: "A", content: "192.0.2.1" });
  const taken = await make();
  expect([taken.status, taken.data.code, taken.data.hostname]).toEqual([409, "name-taken", SHARE_HOST]);
  expect((await all()).shares).toEqual([]);
  expect(list()).toEqual([own(), NONE]);
  const choose = (hostname: string) => user(b, "POST", "/api/shares/address", { hostname });
  for (const bad of [HOST, "contract.dev", "a.b.contract.dev", "x.evil.dev", "evilcontract.dev", "no spaces.contract.dev", ""]) expect([bad, (await choose(bad)).status]).toEqual([bad, 400]);
  expect((await choose(SHARE_HOST)).data.code).toBe("name-taken");
  expect((await choose("Team.contract.dev")).data.address).toEqual({ state: "ready", hostname: "team.contract.dev" });
  b.cf.failLists = true;
  const failed = await make();
  expect([failed.status, failed.data.code]).toEqual([409, "cloudflare"]);
  expect((await all()).shares).toEqual([]);
  b.cf.failLists = false;
  const good = await make();
  expect(good.status).toBe(201);
  expect(good.data.link).toStartWith("https://team.contract.dev/t/");
  expect(list()).toEqual([own(), second("team.contract.dev"), NONE]);
  expect((await all()).address).toMatchObject({ state: "open", hostname: "team.contract.dev" });
  expect((await choose("other.contract.dev")).status).toBe(409);
  await user(b, "DELETE", `${T(b, id)}/share`);
  // Back to the usual name once it is free: the board's own record goes, theirs was never touched.
  expect(b.cf.records.find((r) => r.id === "theirs")).toEqual({ id: "theirs", name: SHARE_HOST, type: "A", content: "192.0.2.1" });
  b.cf.records = b.cf.records.filter((r) => r.id !== "theirs");
  expect((await choose(SHARE_HOST)).status).toBe(200);
  expect(names()).toEqual([HOST]);
  expect(list()).toEqual([own(), NONE]);
  expect(b.cf.calls.some((c) => c.includes("theirs"))).toBe(false);
}, 90_000);

test("sharing opens the second name, a restart and the setup keep it, and the port answers", async () => {
  const link = await share(b, id);
  expect(list()).toEqual([own(), second(), NONE]);
  expect(names()).toEqual([SHARE_HOST, HOST].sort());
  const rec = b.cf.records.find((r) => r.name === SHARE_HOST)!;
  expect([rec.type, rec.content]).toEqual(["CNAME", b.cf.records.find((r) => r.name === HOST)!.content]);
  const maya = await comesIn(b, id, link, "Maya");
  const writes = b.cf.calls.length;
  await restart(b);
  await until(async () => (await all()).address.state === "open", 15_000, "open again");
  expect((await maya.get(T(b, id))).status).toBe(200);
  expect(b.cf.calls.slice(writes)).toEqual([]);
  // The web address's setup (stopped half way, then run again) writes the whole list too, with both.
  const lists = b.cf.lists.length;
  await restart(b, () => {
    const file = join(b.d.home, "cloudflare.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), enabled: false, stage: "tunnel" }));
  });
  expect((await user(b, "POST", "/api/remote/cloudflare/setup", { hostname: HOST, emails: ["owner@example.com"] })).status).toBe(202);
  await until(async () => (await b.d.api("GET", "/api/remote/cloudflare")).data.ready, 20_000, "the setup");
  expect(b.cf.lists.length).toBeGreaterThan(lists);
  expect((await maya.get(T(b, id))).status).toBe(200);
  for (const l of b.cf.lists.slice(lists)) expect(l).toEqual([own(), second(), NONE]);
}, 90_000);

test("the port is lost over a restart: the name leaves the tunnel until the port is free again", async () => {
  b.d.kill();
  await b.d.exited();
  const gone = await intruder();
  try {
    await b.d.respawn();
    await until(() => list()!.length === 2, 15_000, "the name leaves the list");
    expect(list()).toEqual([own(), NONE]);
    const a = (await all()).address;
    expect([a.state, a.error.includes(`port ${b.d.sharePort}`)]).toEqual(["failed", true]);
    expect((await all()).shares).toHaveLength(1);
  } finally {
    await gone();
  }
  await until(async () => (await all()).address.state === "open", 20_000, "open again");
  expect(list()).toEqual([own(), second(), NONE]);
  for (const l of b.cf.lists) expect(l[0]).toEqual(own());
}, 90_000);

test("a day after the last share the address closes and its record stays; the next share opens it again", async () => {
  await user(b, "DELETE", `${T(b, id)}/share`);
  expect(list()).toEqual([own(), second(), NONE]);
  const at = Date.parse(readShares(b).address.closesAt);
  expect(Math.abs(at - Date.now() - 86_400_000)).toBeLessThan(60_000);
  // Meanwhile every link says it has closed, on every path.
  for (const p of ["/t/AAAAAAAAAA", "/", "/assets/share.js", "/anything"]) {
    const r = await call(b.d, "GET", p);
    expect([p, r.status, r.text.includes("This link has closed")]).toEqual([p, 410, true]);
  }
  await restart(b, () => {
    const f = readShares(b);
    f.address.closesAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(sharesFile(b), JSON.stringify(f));
  });
  await until(() => list()!.length === 2, 15_000, "the address closes");
  expect(list()).toEqual([own(), NONE]);
  await until(async () => !(await listens()), 10_000, "the port closes");
  expect(names()).toEqual([SHARE_HOST, HOST].sort());
  const records = b.cf.calls.filter((c) => c.startsWith("POST") && c.endsWith("dns_records")).length;
  parseLink((await make()).data.link);
  expect(list()).toEqual([own(), second(), NONE]);
  expect(b.cf.calls.filter((c) => c.startsWith("POST") && c.endsWith("dns_records"))).toHaveLength(records);
}, 90_000);

test("turning off the web address removes both names, and people see nothing any more", async () => {
  const off = await user(b, "POST", "/api/remote/cloudflare/off", {});
  expect([off.status, off.data.warning ?? null]).toEqual([200, null]);
  expect(b.cf.records).toEqual([]);
  await until(async () => (await all()).address.state === "none", 10_000, "no address");
  await until(() => readShares(b).address.dnsRecordId == null, 10_000, "the record is forgotten");
  const c = new Colleague(b, { sid: "AAAAAAAAAA", secret: "A".repeat(43), link: "" });
  expect((await c.get("/t/AAAAAAAAAA").catch(() => ({ status: 0 }))).status).not.toBe(200);
}, 60_000);
