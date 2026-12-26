// Recordings on the chat's file cards (happy-dom, with a stand-in for the sound): play, pause, move, one at a time, and
// a chat update that draws the cards anew.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response('{"size":770048}', { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

class Sound extends EventTarget {
  static made: Sound[] = [];
  paused = true;
  currentTime = 0;
  duration = NaN;
  constructor(readonly src: string) { super(); Sound.made.push(this); }
  say(type: string) { this.dispatchEvent(new Event(type)); }
  async play() { this.paused = false; this.say("play"); }
  pause() { if (this.paused) return; this.paused = true; this.say("pause"); }
  removeAttribute() {}
  load() {}
}
(globalThis as any).Audio = Sound;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");

const at = (c: string, ext = "mp3") => `/api/attachments/${c.repeat(32)}.${ext}`;
/** Two recordings of their own for each test: one that played keeps its place for a second after its card is gone. */
const two = (a: string, b: string) => `[Voice 1.mp3](${at(a)})\n[Kitchen.m4a](${at(b, "m4a")})`;

let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; Sound.made = []; });
function render(text: string) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = (t: string) => act(() => root.render(createElement(Markdown, { text: t })));
  draw(text);
  unmount = () => act(() => root.unmount());
  return draw;
}
const card = (n: number) => {
  const c = document.querySelectorAll<HTMLElement>(".file-card.audio")[n];
  return { button: c.querySelector<HTMLButtonElement>(".audio-play")!, slider: c.querySelector("input")!, seek: c.querySelector<HTMLElement>(".audio-seek")!, time: c.querySelector(".audio-time")!, note: c.querySelector(".audio-note")!, size: c.querySelector<HTMLElement>(".file-size")! };
};
const press = (n: number) => act(async () => card(n).button.click());

test("nothing loads before play; then the card shows a slider and the time, and stays open while paused", async () => {
  const TWO = two("a", "b");
  render(TWO);
  await act(async () => {});
  expect(Sound.made).toEqual([]);
  expect(card(0).size.textContent).toBe("Audio · 752 KB");
  expect(card(0).button.getAttribute("aria-label")).toBe("Play Voice 1.mp3");
  expect([card(0).seek.hidden, card(1).seek.hidden]).toEqual([true, true]);
  await press(0);
  const [s] = Sound.made;
  expect(s.src).toBe(at("a"));
  Object.assign(s, { duration: 47.6, currentTime: 12.3 });
  s.say("timeupdate");
  expect(card(0).button.getAttribute("aria-label")).toBe("Pause Voice 1.mp3");
  expect(card(0).time.textContent).toBe("0:12 / 0:47");
  expect([card(0).seek.hidden, card(1).seek.hidden]).toEqual([false, true]);
  expect([card(0).slider.getAttribute("aria-label"), card(0).slider.getAttribute("aria-valuetext")]).toEqual(["Position in Voice 1.mp3", "0:12 of 0:47"]);
  card(0).slider.value = "30";
  act(() => { card(0).slider.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(s.currentTime).toBe(30);
  await press(0);
  expect([s.paused, card(0).seek.hidden, card(0).time.textContent]).toEqual([true, false, "0:30 / 0:47"]);
});

test("starting one recording pauses the other, which keeps its place", async () => {
  const TWO = two("1", "2");
  render(TWO);
  await press(0);
  Object.assign(Sound.made[0], { duration: 60, currentTime: 9 });
  await press(1);
  expect(Sound.made.map((s) => s.paused)).toEqual([true, false]);
  expect(card(0).button.getAttribute("aria-label")).toBe("Play Voice 1.mp3");
  expect(card(0).time.textContent).toBe("0:09 / 1:00");
});

test("a chat update draws the cards anew and the recording plays on", async () => {
  const TWO = two("3", "4");
  const draw = render(TWO);
  await press(0);
  Object.assign(Sound.made[0], { duration: 60, currentTime: 9 });
  const before = card(0).button;
  draw(`${TWO}\n\nOne more line`);
  expect(card(0).button).not.toBe(before);
  // Also when the message is drawn as a new one (a sent message takes its place in the list).
  unmount();
  render(TWO);
  await new Promise((r) => setTimeout(r, 1100));
  expect(Sound.made).toHaveLength(1);
  expect(Sound.made[0].paused).toBe(false);
  expect(card(0).button.getAttribute("aria-label")).toBe("Pause Voice 1.mp3");
  expect(card(0).time.textContent).toBe("0:09 / 1:00");
});

test("a recording whose chat was closed stops", async () => {
  const TWO = two("5", "6");
  render(TWO);
  await press(0);
  unmount();
  await new Promise((r) => setTimeout(r, 1100));
  expect(Sound.made[0].paused).toBe(true);
});

test("a type the browser can't play says so, and play tries again", async () => {
  render(`[Old.ogg](${at("c", "ogg")})`);
  await press(0);
  Sound.made[0].say("error");
  expect(card(0).note.textContent).toBe("Can't play here. Download it.");
  expect([card(0).size.hidden, card(0).seek.hidden]).toEqual([true, true]);
  expect(card(0).button.getAttribute("aria-label")).toBe("Play Old.ogg");
  await press(0);
  expect(Sound.made).toHaveLength(2);
  expect([card(0).note.textContent, card(0).size.hidden]).toEqual(["", false]);
});
