// Videos on the chat's file cards (happy-dom, where nothing really plays: `play` and `pause` are stood in for): the card,
// full screen, one at a time, and chat updates that must leave the playing video on the page.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response('{"size":6330839}', { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const plays = new WeakSet<object>();
const proto = HTMLMediaElement.prototype as any;
Object.defineProperty(proto, "paused", { configurable: true, get() { return !plays.has(this); } });
Object.defineProperty(proto, "played", { configurable: true, get() { return { length: plays.has(this) ? 1 : 0 }; } });
proto.play = async function () { if (!plays.has(this)) { plays.add(this); this.dispatchEvent(new Event("play")); } };
proto.pause = function () { plays.delete(this); };
proto.load = () => {};

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");

const at = (c: string, ext = "mp4") => `/api/attachments/${c.repeat(32)}.${ext}`;
let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; });
function render(text: string) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = (t: string) => act(() => root.render(createElement(Markdown, { text: t })));
  draw(text);
  unmount = () => act(() => root.unmount());
  return draw;
}
const videos = () => [...document.querySelectorAll<HTMLVideoElement>(".file-card.video video")];

test("the card: the video with the browser's controls, its size, Full screen and Download", async () => {
  render(`Here it is.\n\n[order.mp4](${at("a")})`);
  await act(async () => {});
  const [v] = videos();
  expect([v.hasAttribute("controls"), v.hasAttribute("playsinline"), v.hasAttribute("autoplay"), v.getAttribute("preload")]).toEqual([true, true, false, "metadata"]);
  expect(v.getAttribute("src")).toBe(`${at("a")}?name=order.mp4#t=0.001`);
  const card = document.querySelector(".file-card.video")!;
  expect(card.querySelector(".file-size")!.textContent).toBe("Video · 6.0 MB");
  expect(card.querySelector(".video-full")!.textContent).toBe("Full screen");
  expect([card.querySelector(".file-btn")!.getAttribute("href"), card.querySelector(".file-btn")!.getAttribute("aria-label")]).toEqual([`${at("a")}?download=1&name=order.mp4`, "Download order.mp4"]);
});

test("Full screen plays the video on the whole screen, an iPhone in its own way", async () => {
  render(`[order.mp4](${at("b")})`);
  const v = videos()[0] as any;
  let phone = 0;
  v.webkitEnterFullscreen = () => { phone++; };
  Object.defineProperty(v, "readyState", { configurable: true, value: 1 });
  const press = () => act(async () => document.querySelector<HTMLElement>(".video-full")!.click());
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false });
  await press();
  expect([v.paused, phone]).toEqual([false, 1]);
  let whole = 0;
  v.requestFullscreen = async () => { whole++; };
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
  await press();
  expect([whole, phone]).toEqual([1, 1]);
});

test("a chat update draws the message around the playing video, which never leaves the page", () => {
  const draw = render(`Look:\n\nThe order [order.mp4](${at("c")})`);
  const [v] = videos();
  void v.play();
  let left = 0;
  const watch = new MutationObserver((all) => { for (const m of all) if ([...m.removedNodes].some((n) => n.contains(v))) left++; });
  watch.observe(document.body, { childList: true, subtree: true });
  draw(`New\n\nLook now:\n\nThe **order** [order.mp4](${at("c")}) is here\n\n- and more`);
  for (const m of watch.takeRecords()) if ([...m.removedNodes].some((n) => n.contains(v))) left++;
  expect([videos()[0] === v, videos().length, v.paused, left]).toEqual([true, 1, false, 0]);
  expect(document.querySelector(".md")!.textContent!.replace(/\s+/g, " ")).toContain("New Look now: The order");
  expect([...document.querySelectorAll(".md strong, .md li")].map((e) => e.tagName)).toEqual(["STRONG", "LI"]);
});

test("a message drawn as a new one takes its playing video over; a closed chat ends it", async () => {
  const text = `[order.mp4](${at("d")})`;
  render(text);
  const [v] = videos();
  void v.play();
  unmount();
  render(text);
  await new Promise((r) => setTimeout(r, 1100));
  expect([videos()[0] === v, videos().length, v.paused]).toEqual([true, 1, false]);
  unmount();
  await new Promise((r) => setTimeout(r, 1100));
  expect([v.paused, v.isConnected]).toEqual([true, false]);
});

test("one plays at a time: videos and recordings", async () => {
  const sounds: HTMLAudioElement[] = [];
  const Real = globalThis.Audio;
  globalThis.Audio = function (src: string) { const a = new Real(src); sounds.push(a); return a; } as unknown as typeof Audio;
  render(`[one.mp4](${at("e")})\n\n[two.mp4](${at("f")})\n\n[voice.mp3](${at("1", "mp3")})`);
  const [one, two] = videos();
  void one.play();
  void two.play();
  expect([one.paused, two.paused]).toEqual([true, false]);
  await act(async () => document.querySelector<HTMLElement>(".audio-play")!.click());
  expect([two.paused, sounds[0].paused]).toEqual([true, false]);
  void one.play();
  expect([one.paused, sounds[0].paused]).toEqual([false, true]);
  globalThis.Audio = Real;
});

test("a video the browser can't play is the small card that says so", () => {
  render(`[a.mp4](${at("2")})\n\n[only-sound.mp4](${at("3")})`);
  const [a, b] = videos();
  a.dispatchEvent(new Event("error"));
  Object.defineProperty(b, "videoWidth", { value: 0 });
  b.dispatchEvent(new Event("loadedmetadata"));
  const cards = [...document.querySelectorAll(".file-card.video")];
  expect(cards.map((c) => [c.classList.contains("bad"), c.querySelector(".video-note")!.textContent, !!c.querySelector("[download]")])).toEqual([[true, "Can't play here. Download it.", true], [true, "Can't play here. Download it.", true]]);
});
