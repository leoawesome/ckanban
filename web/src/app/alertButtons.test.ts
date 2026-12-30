// What an alert shows and what its buttons do: the real service worker (public/sw.js) with stand-in alerts and board.
import { beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { cardFromHash } from "../features/chat/sendCards";

const PUBLIC = join(import.meta.dir, "../../public");
const SOURCE = readFileSync(join(PUBLIC, "sw.js"), "utf8");
const ORIGIN = "http://board.test";
const ANDROID = "Mozilla/5.0 (Linux; Android 16) Chrome/144";

let on: Record<string, (e: any) => void> = {};
let alerts: { title: string; [k: string]: any }[] = [];
let posted: { path: string; body: any }[] = [];
let opened: string[] = [];

function start(userAgent: string) {
  on = {}; alerts = []; posted = []; opened = [];
  new Function("self", "caches", "location", "fetch", SOURCE)(
    {
      addEventListener: (n: string, f: any) => { on[n] = f; },
      navigator: { userAgent },
      registration: { showNotification: async (title: string, o: object) => void alerts.push({ title, ...o }) },
      clients: { matchAll: async () => [], openWindow: async (u: string) => void opened.push(u) },
    }, {}, { origin: ORIGIN },
    async (path: string, o: { body: string }) => { posted.push({ path, body: JSON.parse(o.body) }); return new Response("{}"); });
}
beforeEach(() => start(ANDROID));

async function run(name: string, event: object) {
  const work: Promise<unknown>[] = [];
  on[name]({ ...event, waitUntil: (p: Promise<unknown>) => { work.push(p); } });
  await Promise.all(work);
}
const push = (send: object | null) => run("push", { data: { json: () => ({
  title: "Message to Mei", body: "Saturday works.", url: "http://localhost:4000/#/bakery/t_1", tag: "c1", messageId: "m1", ...(send ? { send } : {}),
}) } });
const press = (action: string) => {
  const { title: _, ...n } = alerts.at(-1)!;
  return run("notificationclick", { action, notification: { ...n, close() {} } });
};
const CARD = { board: "bakery", ticketId: "t_1", id: "card1", version: 3, to: "Mei", where: "WhatsApp", buttons: true };

// Chrome on Android reported a press on the first of two buttons as the second one, in both orders.
test("a message's alert on Android has one button, Send", async () => {
  await push(CARD);
  expect(alerts[0].actions).toEqual([{ action: "send", title: "Send" }]);
});

test("no buttons where the text is cut off or on other devices, or for an alert without a message", async () => {
  await push({ ...CARD, buttons: false });
  await push(null);
  start("Mozilla/5.0 (Macintosh) Chrome/144");
  await push(CARD);
  expect(alerts.every((a) => !a.actions)).toBe(true);
});

test("Send sends the version the alert showed, then offers Undo alone", async () => {
  await push(CARD);
  await press("send");
  expect(posted).toEqual([{ path: "/api/profiles/bakery/tickets/t_1/send-cards/card1/send", body: { version: 3, via: "alert" } }]);
  expect(alerts.at(-1)!.title).toBe("Sending to Mei");
  expect(alerts.at(-1)!.actions).toEqual([{ action: "undo", title: "Undo" }]);
  await press("undo");
  expect(posted.at(-1)!.path).toBe("/api/profiles/bakery/tickets/t_1/send-cards/card1/undo");
  expect(alerts.at(-1)!.title).toBe("Not sent to Mei");
  expect(opened).toEqual([]);
});

test("a tap on the alert itself opens its card and sends nothing", async () => {
  await push(CARD);
  await press("");
  expect(posted).toEqual([]);
  expect(opened).toEqual([`${ORIGIN}/?from=notif#/bakery/t_1?card=card1&read=m1`]);
});

// The daemon's channels.rs `hide` leaves out `send` and names the card in the link instead.
test("an alert with its text hidden has no button, and its tap opens the same card", async () => {
  await run("push", { data: { json: () => ({
    title: "Something needs you", body: "Tap to open it on the board.", url: "http://localhost:4000/#/bakery/t_1?read=m1&card=card1", tag: "c1", messageId: "m1",
  }) } });
  expect([alerts[0].title, alerts[0].body, alerts[0].actions]).toEqual(["Something needs you", "Tap to open it on the board.", undefined]);
  await press("");
  expect(opened).toEqual([`${ORIGIN}/?from=notif#/bakery/t_1?read=m1&card=card1`]);
  expect(cardFromHash("#/bakery/t_1?read=m1&card=card1")).toEqual({ ask: { board: "bakery", ticket: "t_1", card: "card1", edit: false }, hash: "#/bakery/t_1?read=m1" });
});

/** The alpha of every pixel of an 8-bit RGBA picture that isn't interlaced, with its size. */
function alphas(file: string) {
  const b = readFileSync(file);
  const [width, height] = [b.readUInt32BE(16), b.readUInt32BE(20)];
  expect([...b.subarray(24, 29)]).toEqual([8, 6, 0, 0, 0]);
  const data: Buffer[] = [];
  for (let at = 8; at < b.length;) {
    const len = b.readUInt32BE(at);
    if (b.toString("latin1", at + 4, at + 8) === "IDAT") data.push(b.subarray(at + 8, at + 8 + len));
    at += len + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const row = width * 4;
  const px = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const left = x < 4 ? 0 : px[y * row + x - 4], up = y ? px[(y - 1) * row + x] : 0, corner = y && x >= 4 ? px[(y - 1) * row + x - 4] : 0;
      const p = left + up - corner, [a, c, d] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
      const guess = [0, left, up, (left + up) >> 1, a <= c && a <= d ? left : c <= d ? up : corner][kind];
      px[y * row + x] = raw[y * (row + 1) + 1 + x] + guess;
    }
  }
  return { width, height, alpha: Array.from({ length: width * height }, (_, i) => px[i * 4 + 3]) };
}

// Android draws only the shape of the small icon: a picture with no see-through part is a plain square.
test("the small icon of every alert is a shape on clear", async () => {
  await push(CARD);
  await press("send");
  expect(alerts).toHaveLength(2);
  for (const a of alerts) {
    const file = join(PUBLIC, a.badge);
    expect(existsSync(file)).toBe(true);
    const { width, height, alpha } = alphas(file);
    expect([width, height]).toEqual([96, 96]);
    expect(alpha[0]).toBe(0);
    const solid = alpha.filter((v) => v > 128).length / alpha.length;
    expect(solid).toBeGreaterThan(0.2);
    expect(solid).toBeLessThan(0.8);
    expect(a.icon).toBe("/icon-192.png");
  }
});

// A person's message on a shared ticket: the same one button, answered on the share's own address.
const SHARED = { board: "bakery", ticketId: "t_1", id: "m1", version: 2, buttons: true };
const pushShared = (share: object) => run("push", { data: { json: () => ({
  title: "Maya on Flour order", body: "Use the blue one.", url: "http://localhost:4000/#/bakery/t_1", tag: "s1", messageId: "n1", share,
}) } });

test("a person's message can be passed on from its alert on Android, and undone", async () => {
  await pushShared(SHARED);
  expect(alerts[0].actions).toEqual([{ action: "send", title: "Send" }]);
  await press("send");
  expect(posted).toEqual([{ path: "/api/profiles/bakery/tickets/t_1/share/messages/send", body: { items: [{ id: "m1", version: 2 }], via: "alert" } }]);
  expect(alerts.at(-1)!.actions).toEqual([{ action: "undo", title: "Undo" }]);
  await press("undo");
  expect(posted.at(-1)!.path).toBe("/api/profiles/bakery/tickets/t_1/share/messages/m1/undo");
  expect(alerts.at(-1)!.title).toBe("Not sent");
});

test("an alert about a changed decision says yes in its own words", async () => {
  await pushShared({ ...SHARED, send: "Yes, change it" });
  expect(alerts.at(-1)!.actions).toEqual([{ action: "send", title: "Yes, change it" }]);
});

test("a person's message has no button on other devices, and a tap opens what a tap on any alert does", async () => {
  await pushShared({ ...SHARED, buttons: false });
  start("Mozilla/5.0 (iPhone) Safari");
  await pushShared(SHARED);
  expect(alerts.every((a) => !a.actions)).toBe(true);
  await press("");
  expect(posted).toEqual([]);
  expect(opened).toEqual([`${ORIGIN}/?from=notif#/~messages/n1`]);
});
