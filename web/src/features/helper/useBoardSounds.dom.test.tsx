import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; return GlobalRegistrator.unregister(); });

/** Counts the sounds played: every sound here is Chime (2 tones) or Knock (2 tones). */
let tones = 0;
const param = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
class FakeAudio {
  state = "running"; currentTime = 0; destination = {};
  createOscillator() { tones++; return { frequency: param, connect: (n: unknown) => n, start() {}, stop() {} }; }
  createGain() { return { gain: param, connect: (n: unknown) => n }; }
}
(window as unknown as { AudioContext: unknown }).AudioContext = FakeAudio;
(globalThis as unknown as { EventSource: unknown }).EventSource = class { addEventListener() {} close() {} };
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useBoardSounds } = await import("./useBoardSounds");
import type { AlertCard, InboxItem } from "../../lib/api";

type Send = { channel: string; at: string; ok: boolean; devices?: number };
const phone: Send = { channel: "push", at: "", ok: true, devices: 1 };
const mac: Send = { channel: "mac", at: "", ok: true, devices: 1 };
let sends: Send[] = [phone];

const row = (id: string, since = "s1") => ({ profile: "p", id, attention: { kind: "review", label: "", since } }) as InboxItem;
const alert = (firstId: string, ticketId: string, id = firstId) => ({ id, firstId, board: "p", ticketId }) as AlertCard;

let root: ReturnType<typeof createRoot>;
function Page(p: { inbox: InboxItem[]; alerts: AlertCard[] }) {
  useBoardSounds({ ...p, watching: null, tickets: [], board: "p" });
  return null;
}
/** Draws the page with these lists and gives how many sounds that made. The 3 seconds between sounds are skipped. */
async function show(inbox: InboxItem[], alerts: AlertCard[] = []) {
  localStorage.removeItem("ckanban.sound-last");
  const before = tones;
  act(() => root.render(createElement(Page, { inbox, alerts })));
  await Bun.sleep(60); // the look at the notification, then the timer that plays
  return (tones - before) / 2;
}

beforeEach(() => {
  localStorage.clear();
  sends = [phone];
  globalThis.fetch = (async (url: string) => Response.json(String(url).includes("/api/push") ? { publicKey: "", devices: [], dropped: [] } : { id: "m", sends })) as unknown as typeof fetch;
  root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Page, { inbox: [], alerts: [] })));
  window.dispatchEvent(new Event("pointerdown"));
});
afterEach(() => act(() => root.unmount()));

test("a routine ticket that joins the list makes no sound; an urgent alert makes one, and none again for its reminders", async () => {
  expect(await show([row("1")])).toBe(0);
  expect(await show([row("1"), row("2")])).toBe(0);
  expect(await show([row("1"), row("2")], [alert("m1", "2")])).toBe(1);
  expect(await show([row("1"), row("2")], [alert("m1", "2", "m2")])).toBe(0); // reminded
  expect(await show([row("1")], [])).toBe(0);
  expect(await show([row("1"), row("2")], [alert("m1", "2")])).toBe(0); // left and came back
  expect(await show([row("1"), row("2")], [alert("m3", "2"), alert("m1", "2")])).toBe(1); // something new
});

test("no sound on this computer when the alert's notification already sounds on it", async () => {
  sends = [phone, mac];
  expect(await show([row("1")], [alert("m1", "1")])).toBe(0);
  sends = [{ channel: "mac", at: "", ok: true }]; // the Mac's banner is silent
  expect(await show([row("1")], [alert("m1", "1"), alert("m2", "2")])).toBe(1);
});

test("a sound picked for every other ticket plays once per wait, also when the ticket leaves and comes back or turns urgent", async () => {
  localStorage.setItem("ckanban.sounds", JSON.stringify({ urgent: "chime", needYou: "knock", finished: "off" }));
  expect(await show([row("1")])).toBe(1);
  expect(await show([])).toBe(0);
  expect(await show([row("1")])).toBe(0); // the same wait
  expect(await show([row("1")], [alert("m1", "1")])).toBe(0); // it sounded already
  expect(await show([])).toBe(0);
  expect(await show([row("1", "s2")])).toBe(1); // a new question
});

test("urgent turned off stays silent", async () => {
  localStorage.setItem("ckanban.sounds", JSON.stringify({ needYou: "off", finished: "off" })); // saved by an older page
  expect(await show([row("1")], [alert("m1", "1")])).toBe(0);
});
