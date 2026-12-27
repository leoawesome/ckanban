import { expect, test } from "bun:test";
import {
  alertWait, claimTurn, isOwnAction, loadSoundSettings, noteOwnAction, OWN_ACTION_MS, mayPlay, newAlerts, newNeedsYou, noteHeard, pickSound, playDelay, runChanges, saveSoundSettings, SOUND_DEFAULTS, soundedHere, TONES, wasHeard, type Wait,
} from "./sounds";

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

test("settings default to Chime for urgent and Off for the rest, and survive bad data", () => {
  const store = memStore();
  expect(loadSoundSettings(store)).toEqual(SOUND_DEFAULTS);
  expect(SOUND_DEFAULTS).toEqual({ urgent: "chime", needYou: "off", finished: "off" });
  store.setItem("ckanban.sounds", "{not json");
  expect(loadSoundSettings(store)).toEqual(SOUND_DEFAULTS);
  store.setItem("ckanban.sounds", JSON.stringify({ urgent: "siren", needYou: "siren", finished: "bell" }));
  expect(loadSoundSettings(store)).toEqual({ urgent: "chime", needYou: "off", finished: "bell" });
  saveSoundSettings({ urgent: "bell", needYou: "chime", finished: "pop" }, store);
  expect(loadSoundSettings(store)).toEqual({ urgent: "bell", needYou: "chime", finished: "pop" });
  expect(loadSoundSettings(null)).toEqual(SOUND_DEFAULTS);
});

test("settings saved before urgent had its own sound: a picked sound or Off stays, the old default only for urgent", () => {
  const load = (v: object) => { const s = memStore(); s.setItem("ckanban.sounds", JSON.stringify(v)); return loadSoundSettings(s); };
  expect(load({ needYou: "off", finished: "pop" })).toEqual({ urgent: "off", needYou: "off", finished: "pop" });
  expect(load({ needYou: "bell", finished: "off" })).toEqual({ urgent: "bell", needYou: "bell", finished: "off" });
  expect(load({ needYou: "chime", finished: "pop" })).toEqual({ urgent: "chime", needYou: "off", finished: "pop" });
});

const waits = (tickets: string[]): Wait[] => tickets.map((ticket) => ({ id: `${ticket}|review|s`, ticket }));
const rose = (prev: string[] | null, next: string[], watching: string | null, own?: (k: string) => boolean) =>
  newNeedsYou(prev && waits(prev), waits(next), watching, own).length > 0;

test("needs you: only when the count goes up with a new ticket", () => {
  expect(rose(null, ["a/1", "a/2"], null)).toBe(false); // first load or reconnect
  expect(rose(["a/1"], ["a/1", "a/2"], null)).toBe(true);
  expect(rose(["a/1", "a/2"], ["a/1"], null)).toBe(false); // went down
  expect(rose(["a/1"], ["a/2"], null)).toBe(false); // same count, one swapped
  expect(rose(["a/1"], ["a/1"], null)).toBe(false);
});

test("needs you: not for the ticket you are looking at", () => {
  expect(rose(["a/1"], ["a/1", "a/2"], "a/2")).toBe(false);
  expect(rose(["a/1"], ["a/1", "a/2", "b/3"], "a/2")).toBe(true);
  expect(rose(["a/1"], ["a/1", "a/2"], "b/2")).toBe(true); // same id, another board
});

test("needs you: not for a row this tab just put back (Undo, Unsnooze), but yes when it comes back later", () => {
  const t0 = 1_000_000;
  noteOwnAction("a/2", t0);
  const own = (now: number) => (k: string) => isOwnAction(k, now);
  // Undo after Mark done or Snooze, or Unsnooze: the row returns a moment later.
  expect(rose(["a/1"], ["a/1", "a/2"], null, own(t0 + 500))).toBe(false);
  // Another ticket arriving with it still counts.
  expect(rose(["a/1"], ["a/1", "a/2", "a/3"], null, own(t0 + 500))).toBe(true);
  // The same ticket really needing you again later chimes.
  expect(rose(["a/1"], ["a/1", "a/2"], null, own(t0 + OWN_ACTION_MS))).toBe(true);
  // Several keys at once (Undo of Snooze all); same id on another board is not excused.
  noteOwnAction(["a/4", "b/5"], t0);
  expect(isOwnAction("b/5", t0 + 1)).toBe(true);
  expect(isOwnAction("a/5", t0 + 1)).toBe(false);
});

test("finished: not for a move to Done this tab made itself", () => {
  const t = (id: string, status: string) => ({ id, status, running: false, outcome: null });
  const first = runChanges(null, [t("1", "review"), t("2", "review")]);
  const second = runChanges(first.next, [t("1", "done"), t("2", "done")], (id) => id === "1");
  expect(second.finished).toEqual(["2"]);
});

test("finished: a run that ends done, or a move to Done; never on first sight", () => {
  const t = (id: string, status: string, running = false, outcome: string | null = null) => ({ id, status, running, outcome });
  const first = runChanges(null, [t("1", "in_progress"), t("2", "ready"), t("3", "done")]);
  expect(first.ended).toEqual([]);
  expect(first.finished).toEqual([]);
  const second = runChanges(first.next, [t("1", "review", false, "done"), t("2", "done"), t("3", "done"), t("4", "done")]);
  expect(second.ended).toEqual(["1"]);
  expect(second.finished).toEqual(["1", "2"]);
  const third = runChanges(second.next, [t("1", "review", false, "done"), t("5", "in_progress")]);
  expect(third.finished).toEqual([]);
  // A run that stops with another outcome ends (tab title) but doesn't count as finished.
  const fourth = runChanges(third.next, [t("5", "blocked", false, "failed")]);
  expect(fourth.ended).toEqual(["5"]);
  expect(fourth.finished).toEqual([]);
  // A running flag counts as working too.
  const a = runChanges(null, [t("6", "review", true)]);
  expect(runChanges(a.next, [t("6", "review", false, "done")]).finished).toEqual(["6"]);
});

test("one sound per update: urgent, then needs you, then finished; Off plays nothing", () => {
  const s = { urgent: "bell", needYou: "chime", finished: "pop" } as const;
  const all = { urgent: true, needYou: true, finished: true };
  expect(pickSound(all, s)).toBe("bell");
  expect(pickSound({ ...all, urgent: false }, s)).toBe("chime");
  expect(pickSound({ urgent: false, needYou: false, finished: true }, s)).toBe("pop");
  expect(pickSound({ urgent: false, needYou: false, finished: false }, s)).toBe(null);
  expect(pickSound({ urgent: false, needYou: true, finished: false }, SOUND_DEFAULTS)).toBe(null);
  expect(pickSound(all, { ...s, urgent: "off", needYou: "off" })).toBe("pop");
});

test("urgent alerts: new ones only, not the ticket you are looking at, and a reminder is the same wait", () => {
  const a = alertWait({ firstId: "m1", board: "a", ticketId: "1" });
  const loose = alertWait({ firstId: "m2", board: null, ticketId: null });
  expect(newAlerts(null, [a], null)).toEqual([]);
  expect(newAlerts(new Set(), [a, loose], null)).toEqual([a, loose]);
  expect(newAlerts(new Set(["m1"]), [a], null)).toEqual([]);
  expect(newAlerts(new Set(), [a, loose], "a/1")).toEqual([loose]);
});

test("the waits that sounded are kept, the newest 200", () => {
  const store = memStore();
  noteHeard(["x"], store);
  noteHeard(Array.from({ length: 199 }, (_, i) => `w${i}`), store);
  expect(wasHeard("x", store)).toBe(true);
  noteHeard(["y"], store);
  expect([wasHeard("x", store), wasHeard("w0", store), wasHeard("y", store)]).toEqual([false, true, true]);
});

test("a notification sounds here when it went to this browser, or to another one on this computer", () => {
  const push = [{ channel: "push", ok: true, devices: 2 }], mac = [{ channel: "mac", ok: true, devices: 1 }];
  expect(soundedHere(push, { push: true, thisMac: false })).toBe(true); // the phone the page is open on
  expect(soundedHere(push, { push: true, thisMac: true })).toBe(false); // only the phone got it
  expect(soundedHere(push, { push: false, thisMac: false })).toBe(false);
  expect(soundedHere(mac, { push: false, thisMac: true })).toBe(true);
  expect(soundedHere(mac, { push: true, thisMac: false })).toBe(false);
  expect(soundedHere([{ channel: "mac", ok: true }], { push: false, thisMac: true })).toBe(false); // the silent banner
  expect(soundedHere([{ channel: "mac", ok: false, devices: 0 }], { push: true, thisMac: true })).toBe(false);
});

test("at most one sound per 3 seconds across the device's tabs", () => {
  expect(mayPlay(null, 1000)).toBe(true);
  expect(mayPlay(1000, 3999)).toBe(false);
  expect(mayPlay(1000, 4000)).toBe(true);
  expect(mayPlay(9000, 1000)).toBe(true); // clock went back
  const store = memStore();
  expect(claimTurn(10_000, store)).toBe(true);
  expect(claimTurn(10_500, store)).toBe(false); // another tab, same burst
  expect(claimTurn(12_999, store)).toBe(false);
  expect(claimTurn(13_000, store)).toBe(true);
});

test("the visible tab goes first, hidden tabs wait", () => {
  expect(playDelay(true, 0.9)).toBe(0);
  expect(playDelay(false, 0)).toBe(400);
  expect(playDelay(false, 1)).toBe(700);
  expect(playDelay(false, 5)).toBe(700);
});

test("sounds are short and soft", () => {
  for (const tones of Object.values(TONES)) {
    expect(Math.max(...tones.map((t) => t.at + t.dur))).toBeLessThanOrEqual(1.2);
    for (const t of tones) expect(t.gain).toBeLessThanOrEqual(0.4);
  }
});
