// Outside-in contract: what a colleague can use up on a shared ticket, and ends that can't be saved (contracts/api.md
// "Sharing a ticket", data-files.md `shares.json`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { until } from "./daemon";
import { type Colleague, comesIn, readShares, restart, SHARE_HOST, share, type ShareBoard, shareBoard, sharesFile, T, ticket, user } from "./share";

let b: ShareBoard;
beforeAll(async () => { b = await shareBoard("Limits"); }, 90_000);
afterAll(() => b?.stop(), 30_000);

const MB = 1024 * 1024;
const all = async () => (await user(b, "GET", "/api/shares")).data;
const share_ = async (id: string) => (await user(b, "GET", `${T(b, id)}/share`)).data.share;
const blocker = () => join(b.d.home, "shares.json.tmp");
/** Stands for a full disk: `shares.json` can't be written. */
const jam = () => mkdirSync(blocker());
const unjam = () => { if (existsSync(blocker())) rmdirSync(blocker()); };
const saved = (id: string) => readShares(b).shares.find((s: any) => s.ticketId === id);
const upload = (c: Colleague, text: string) => c.call("POST", `${c.base}/attachments`, undefined, { raw: new TextEncoder().encode(text), headers: { "content-type": "application/octet-stream", "x-file-name": "a.txt" } });
const kept = (url: string) => existsSync(join(b.d.home, "attachments", url.split("/").pop()!));

test("Stop and Remove that can't be saved hold at once, say so, and are saved as soon as they can be", async () => {
  const [id, other] = [await ticket(b, "Stop unsaved"), await ticket(b, "Remove unsaved")];
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const ben = await comesIn(b, other, await share(b, other), "Ben");
  expect((await all()).unsaved).toBe(false);
  jam();
  try {
    expect((await user(b, "DELETE", `${T(b, id)}/share`)).status).toBe(200);
    const person = (await share_(other)).people[0];
    const removed = await user(b, "DELETE", `${T(b, other)}/share/people/${person.id}`);
    expect([removed.status, removed.data.share?.people]).toEqual([200, []]);
    expect([(await maya.me()).state, (await ben.me()).state]).toEqual(["ended", "ended"]);
    expect((await all()).unsaved).toBe(true);
    // Told outside the page too: it can stay unsaved for long.
    await until(async () => (await user(b, "GET", "/api/messages")).data.rows.some((r: any) => /couldn't be saved/.test(r.oneLine)), 30_000, "the alert");
  } finally {
    unjam();
  }
  await until(async () => (await all()).unsaved === false, 15_000, "saved after all");
  expect(saved(id).why).toBe("stopped");
  expect(saved(other).people[0].state).toBe("removed");
  await restart(b);
  expect([(await maya.me()).state, (await ben.me()).state]).toEqual(["ended", "ended"]);
}, 90_000);

test("a restart before it could be saved opens nothing again: all sharing ends", async () => {
  const [id, other] = [await ticket(b, "Stop, then restart"), await ticket(b, "Beside it")];
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const ben = await comesIn(b, other, await share(b, other), "Ben");
  jam();
  try {
    expect((await user(b, "DELETE", `${T(b, id)}/share`)).status).toBe(200);
    await restart(b);
    expect((await maya.me()).state).toBe("ended");
    expect((await maya.get(T(b, id))).status).toBe(404);
    // Which change was lost isn't known any more, so nobody stays in.
    expect((await ben.me()).state).toBe("ended");
    await until(async () => (await user(b, "GET", "/api/messages")).data.rows.some((r: any) => /all sharing ended/i.test(r.oneLine)), 30_000, "the alert");
  } finally {
    unjam();
  }
  await until(async () => (await all()).unsaved === false, 15_000, "saved after all");
  await restart(b);
  expect((await ben.me()).state).toBe("ended");
  // The address and the name are still known: sharing again needs no new setup.
  expect((await all()).ownerName).toBe("Leo");
  await share(b, id);
}, 90_000);

test("letting somebody in that can't be saved is refused, and they stay outside", async () => {
  const id = await ticket(b, "Let in unsaved");
  const link = await share(b, id, true);
  const { Colleague } = await import("./share");
  const maya = new Colleague(b, link);
  await maya.join("Maya");
  const one = (await share_(id)).joins[0];
  jam();
  try {
    expect((await user(b, "POST", `${T(b, id)}/share/joins/${one.id}`, { answer: "let-in", name: "Maya" })).status).toBe(500);
    expect((await maya.me()).state).toBe("waiting");
  } finally {
    unjam();
  }
  expect((await user(b, "POST", `${T(b, id)}/share/joins/${one.id}`, { answer: "let-in", name: "Maya" })).status).toBe(200);
}, 60_000);

test("uploads: 500 MB a share across everybody", async () => {
  const id = await ticket(b, "Uploads");
  const link = await share(b, id);
  const maya = await comesIn(b, id, link, "Maya");
  expect((await upload(maya, "x".repeat(1000))).status).toBe(201);
  await restart(b, () => {
    const f = readShares(b);
    f.shares.find((s: any) => s.ticketId === id).uploaded = 500 * MB - 2000;
    writeFileSync(sharesFile(b), JSON.stringify(f));
  });
  // Another person has the same total. It also counts files no message used yet.
  const ben = await comesIn(b, id, link, "Ben");
  const files = readdirSync(join(b.d.home, "attachments")).length;
  const full = await upload(ben, "x".repeat(1500));
  expect([full.status, full.data.error]).toEqual([413, "the files on this ticket reached 500 MB together; no more can be added"]);
  expect(readdirSync(join(b.d.home, "attachments"))).toHaveLength(files);
  expect((await upload(ben, "x".repeat(900))).status).toBe(201);
  expect((await upload(maya, "x".repeat(900))).status).toBe(413);
}, 60_000);

test("uploads no message used go when the share ends and after a day; used ones stay", async () => {
  const id = await ticket(b, "Unused files");
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  const [used, old, late] = [(await upload(maya, "used")).data.url, (await upload(maya, "old")).data.url, (await upload(maya, "late")).data.url];
  expect((await maya.says("look", { files: [`${used}?name=a.txt`] })).status).toBe(201);
  await restart(b, () => {
    const f = readShares(b);
    for (const u of f.shares.find((s: any) => s.ticketId === id).uploads ?? []) if (old.endsWith(u.name)) u.at = new Date(Date.now() - 25 * 3_600_000).toISOString();
    writeFileSync(sharesFile(b), JSON.stringify(f));
  });
  await until(() => !kept(old), 10_000, "a day is over");
  expect([kept(used), kept(late)]).toEqual([true, true]);
  await user(b, "DELETE", `${T(b, id)}/share`);
  await until(() => !kept(late), 10_000, "the share ended");
  expect(kept(used)).toBe(true);
}, 60_000);

test("uploads are refused while the disk is nearly full", async () => {
  const id = await ticket(b, "Full disk");
  const maya = await comesIn(b, id, await share(b, id), "Maya");
  await restart(b, () => { b.d.env.CKANBAN_SHARE_DISK_FREE = String(100 * MB); });
  const r = await upload(maya, "hello");
  expect([r.status, r.data.error]).toEqual([507, "the computer that shares this ticket is almost out of space; no file can be added now"]);
  await restart(b, () => { delete b.d.env.CKANBAN_SHARE_DISK_FREE; });
  expect((await upload(maya, "hello")).status).toBe(201);
}, 60_000);

test("a person has 4 reads at a time; more wait in line and are answered, others aren't held up", async () => {
  const id = await ticket(b, "Reads");
  const link = await share(b, id);
  const [maya, ben] = [await comesIn(b, id, link, "Maya"), await comesIn(b, id, link, "Ben")];
  // What the page asks for at once, several times over.
  const paths = ["", "/outputs", "/diff", "/usage", "/guests", "/conversation"];
  const alone: number[] = [];
  for (const p of paths) alone.push((await maya.get(T(b, id) + p)).status);
  expect(alone.slice(0, 2)).toEqual([200, 200]);
  const many = await Promise.all(Array.from({ length: 24 }, (_, i) => maya.get(T(b, id) + paths[i % 6])));
  expect(many.map((r) => r.status)).toEqual(Array.from({ length: 24 }, (_, i) => alone[i % 6]));
  // Four reads whose question isn't finished yet.
  const slow = Array.from({ length: 4 }, () => {
    let answered = () => {};
    const done = new Promise<void>((r) => (answered = r));
    const q = request({ host: "127.0.0.1", port: b.d.sharePort, method: "POST", path: `${T(b, id)}/find-files`, agent: false, setHost: false,
      headers: { host: SHARE_HOST, cookie: maya.cookie, origin: `https://${SHARE_HOST}`, "content-type": "application/json", "content-length": "12" } }, (r) => (r.resume(), answered()));
    q.on("error", () => {});
    q.write('{"path');
    return { done, finish: () => q.end("s\":[]}") };
  });
  await Bun.sleep(500);
  let fifth = 0;
  const waits = maya.get(T(b, id)).then((r) => (fifth = r.status));
  await Bun.sleep(1000);
  expect(fifth).toBe(0);
  expect((await ben.get(T(b, id))).status).toBe(200);
  // What isn't a read of the ticket goes on.
  expect((await maya.call("POST", `${maya.base}/here`)).status).toBe(204);
  slow[0].finish();
  await waits;
  expect(fifth).toBe(200);
  slow.slice(1).forEach((s) => s.finish());
  await Promise.all(slow.map((s) => s.done));
}, 60_000);
