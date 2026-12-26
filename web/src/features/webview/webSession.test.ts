import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { RESUME_MS, WebSession } from "./webSession";

class Sock {
  static all: Sock[] = [];
  readyState = 0;
  binaryType = "";
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  constructor() { Sock.all.push(this); }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen!(); }
  say(m: object) { this.onmessage!({ data: JSON.stringify(m) }); }
  lose() { this.readyState = 3; this.onclose!(); }
  async picture(n: number, sharp = false) {
    this.say({ t: "picture", n, w: 8, h: 6, sharp });
    this.onmessage!({ data: new ArrayBuffer(4) });
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
  heard = (t: string) => this.sent.filter((m) => m.t === t);
}
const size = { w: 800, h: 600, dpr: 1, phone: false }, PAGE = "http://localhost:5173/cart";
let drawn: number[], sharp: string[], s: WebSession;
const last = () => Sock.all.at(-1)!;
const make = (more: object = {}) => new WebSession({ ...more, socketUrl: "ws://x", size: () => size, draw: async (h) => { if (h.n === 66) throw new Error("bad picture"); drawn.push(h.n); }, onSharp: (_, __, p) => { sharp.push(p.share); }, onPart() {}, onParts() {}, onNote() {}, socket: () => new Sock() as unknown as WebSocket });
const started = (session = "s1") => last().say({ t: "started", session, browser: { id: "main", name: "Kanban" } });
const page = (url = PAGE, more: object = {}) => last().say({ t: "page", url, share: url, title: "Cart", loading: false, back: false, local: true, signedIn: false, ...more });
beforeEach(() => { jest.useFakeTimers(); Sock.all = []; drawn = []; sharp = []; s = make(); });
afterEach(() => { s.end(); jest.useRealTimers(); });
const open = () => { s.open(PAGE, "main"); last().open(); started(); page(); };

test("opening says the page, the browser and the view's size; the next address goes to the same page", () => {
  open();
  expect(last().sent).toEqual([{ t: "start", url: PAGE, browser: "main", ...size }]);
  s.open("localhost:5173/x");
  expect(Sock.all).toHaveLength(1);
  expect(last().sent.at(-1)).toEqual({ t: "go", url: "localhost:5173/x" });
});

test("each drawn picture is answered, also one that can't be drawn; none while hidden", async () => {
  open();
  await last().picture(1);
  await last().picture(66);
  expect(last().heard("seen")).toEqual([{ t: "seen", n: 1 }, { t: "seen", n: 66 }]);
  s.show(false);
  await last().picture(67);
  expect(last().heard("seen")).toHaveLength(2);
  s.show(true);
  expect(last().sent.slice(-2)).toEqual([{ t: "show", on: true }, { t: "seen", n: 67 }]);
  expect(drawn).toEqual([1, 67]);
});

test("a lost connection comes back to the same page, and says nothing twice", async () => {
  open();
  s.hold(true);
  last().lose();
  expect(s.get().link).toBe("lost");
  expect(s.send({ t: "back" })).toBe(false);
  jest.advanceTimersByTime(500);
  expect(Sock.all).toHaveLength(2);
  last().open();
  expect(last().sent[0]).toEqual({ t: "start", resume: "s1", browser: "main", ...size });
  started();
  expect(s.get().link).toBe("on");
  expect(last().heard("hold")).toEqual([{ t: "hold", on: true }]);
  expect(last().heard("go")).toEqual([]);
});

test("away longer than the board keeps a page: it opens the last address again", () => {
  open();
  page("http://localhost:5173/checkout");
  last().lose();
  jest.setSystemTime(Date.now() + RESUME_MS + 1000);
  jest.advanceTimersByTime(500);
  last().open();
  expect(last().sent[0]).toMatchObject({ t: "start", url: "http://localhost:5173/checkout" });
  expect(last().sent[0]).not.toHaveProperty("resume");
});

test("a phone that looks again connects at once", () => {
  open();
  s.show(false);
  last().lose();
  for (let i = 0; i < 4; i++) { jest.advanceTimersByTime(5000); last().lose(); }
  const n = Sock.all.length;
  s.show(true);
  expect(Sock.all).toHaveLength(n + 1);
});

test("a question is answered only by answer(), once, and the next waits its turn", () => {
  open();
  last().say({ t: "question", id: "q1", kind: "confirm", text: "Pay?" });
  last().say({ t: "question", id: "q2", kind: "alert", text: "Hi" });
  jest.advanceTimersByTime(60_000);
  s.show(false); s.show(true);
  expect(last().heard("answer")).toEqual([]);
  s.answer(s.get().questions[0], true);
  expect(last().heard("answer")).toEqual([{ t: "answer", id: "q1", ok: true }]);
  expect(s.get().questions.map((q) => q.id)).toEqual(["q2"]);
  last().lose();
  s.answer(s.get().questions[0], true);
  expect(s.get().questions.map((q) => q.id)).toEqual(["q2"]);
});

test("while commenting every page is held, and a sharp picture belongs to its page", async () => {
  open();
  s.hold(true);
  await last().picture(1, true);
  expect(sharp).toEqual([PAGE]);
  page("http://localhost:5173/x", { loading: true });
  expect(last().heard("hold")).toHaveLength(1);
  page("http://localhost:5173/x");
  expect(last().heard("hold")).toHaveLength(2);
  s.hold(false);
  await last().picture(2, true);
  expect(sharp).toHaveLength(1);
});

test("waiting, errors and the end", () => {
  s.open(PAGE);
  last().open();
  last().say({ t: "wait", by: { title: "Logo", board: "Bakery" }, place: 1 });
  expect(s.get().wait).toEqual({ by: { title: "Logo", board: "Bakery" }, place: 1 });
  started();
  expect(s.get().wait).toBeNull();
  last().say({ t: "error", code: "silent", text: "", url: `${PAGE}?key=1`, share: PAGE });
  expect(s.get().error).toEqual({ code: "silent", text: "", share: PAGE });
  s.again();
  expect(last().sent.at(-1)).toEqual({ t: "go", url: `${PAGE}?key=1` });
  expect(s.get().error).toBeNull();
  last().say({ t: "error", code: "address", text: "Not an address" });
  expect(s.get()).toMatchObject({ badAddress: "Not an address", error: null });
  last().say({ t: "closed", why: "idle", text: "" });
  expect(s.get()).toMatchObject({ link: "off", closed: { why: "idle" } });
  jest.advanceTimersByTime(60_000);
  expect(Sock.all).toHaveLength(1);
  s.again();
  expect(Sock.all).toHaveLength(2);
  last().open();
  s.end();
  expect(last().sent.at(-1)).toEqual({ t: "end" });
});

test("a sign-in says so, also when it comes back; what opens after its Chrome window is an ordinary page", () => {
  s = make({ sign: true });
  open();
  expect(last().sent[0]).toMatchObject({ t: "start", sign: true });
  last().lose();
  jest.advanceTimersByTime(600);
  last().open();
  expect(last().sent[0]).toMatchObject({ resume: "s1", sign: true });
  started();
  s.toChrome();
  expect(last().sent.at(-1)).toEqual({ t: "chrome" });
  last().say({ t: "chrome", state: "open", text: "", back: PAGE });
  expect(s.get()).toMatchObject({ link: "off", page: null, chrome: { state: "open", back: PAGE } });
  s.again();
  last().open();
  expect(last().sent[0]).toEqual({ t: "start", url: PAGE, browser: "main", ...size });
  expect(s.get().chrome).toBeNull();
});
