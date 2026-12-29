/**
 * One open browser: the WebSocket, what the page is like now, and getting back after a lost connection. No React, so it
 * can be tested with a stand-in socket. Nothing the user types is kept here or logged.
 */
import { readBoard, type ClosedWhy, type ErrorCode, type FromBoard, type InChrome, type PictureHead, type ToBoard, type ViewSize, type Wait, type WebField, type WebLogins, type WebPage, type WebQuestion, type WebSave } from "./webTalk";

/** A lost connection can go on with its page this long; the board closes the page then. */
export const RESUME_MS = 120_000;
const PAUSES = [500, 1000, 2000, 4000, 5000];

export interface WebState {
  /** "off": nothing asked for yet, or the board said it is over. */
  link: "off" | "opening" | "on" | "lost";
  wait: Wait | null;
  browser: { id: string; name: string } | null;
  page: WebPage | null;
  field: WebField | null;
  /** Goes up with each `field` message, also one that says the same. */
  fieldAt: number;
  /** The saved logins to offer at the field; null: none, or the user closed the list. */
  logins: WebLogins | null;
  /** "Save password?" stands open. */
  save: WebSave | null;
  questions: WebQuestion[];
  error: { code: Exclude<ErrorCode, "address">; text: string; share: string } | null;
  /** The address typed can't be opened. */
  badAddress: string | null;
  closed: { why: ClosedWhy; text: string } | null;
  /** The page went to the Chrome window; it opens here again after that window closed. */
  chrome: InChrome | null;
  /** A picture of the page stands on the screen. */
  drawn: PictureHead | null;
}

const EMPTY: WebState = { link: "off", wait: null, browser: null, page: null, field: null, fieldAt: 0, logins: null, save: null, questions: [], error: null, badAddress: null, closed: null, chrome: null, drawn: null };

export interface SessionDeps {
  socketUrl: string;
  /** The user signs in: tasks wait until this ends. */
  sign?: boolean;
  size: () => ViewSize;
  /** Puts a picture on the screen. */
  draw: (head: PictureHead, bytes: ArrayBuffer) => Promise<void>;
  /** A sharp picture for commenting stands on the screen, of this page. */
  onSharp: (head: PictureHead, bytes: ArrayBuffer, page: WebPage) => void;
  onPart: (m: Extract<FromBoard, { t: "part" }>) => void;
  onParts: (m: Extract<FromBoard, { t: "parts" }>) => void;
  onNote: (text: string) => void;
  socket?: (url: string) => WebSocket;
}

export class WebSession {
  state: WebState = EMPTY;
  private subs = new Set<() => void>();
  private sock: WebSocket | null = null;
  private head: PictureHead | null = null;
  private resume: { id: string; until: number } | null = null;
  private tries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The address asked for last, to open it again. */
  private target = "";
  private browser: string | undefined;
  private visible = true;
  private held = false;
  /** Pictures drawn while hidden: the board hears of the last one only when someone looks again. */
  private unseen: number | null = null;
  private lastDrawn = -1;
  private over = false;
  /** A sign-in goes on in the Chrome window: what opens here after it is an ordinary page. */
  private signed = false;
  private closedList = -1;

  constructor(private deps: SessionDeps) {}

  subscribe = (fn: () => void) => { this.subs.add(fn); return () => { this.subs.delete(fn); }; };
  get = () => this.state;
  private set(patch: Partial<WebState>) {
    this.state = { ...this.state, ...patch };
    this.subs.forEach((f) => f());
  }

  /** Opens `url`: in the page that is open, else in a new one. */
  open(url: string, browser?: string) {
    if (browser) this.browser = browser;
    this.target = url;
    this.set({ error: null, badAddress: null, closed: null, chrome: null });
    if (this.state.link === "on" && this.resume) this.send({ t: "go", url });
    else this.connect(true);
  }

  /** Which browser to open pages in. */
  prefer(browser: string) {
    this.browser = browser;
  }

  /** The address asked for last, once more. */
  again() {
    this.open(this.target);
  }

  get asked() { return this.target; }

  /** False when it couldn't go out: there is no connection now. */
  send(m: ToBoard): boolean {
    if (this.sock?.readyState !== 1) return false;
    this.sock.send(JSON.stringify(m));
    return true;
  }

  reload() {
    this.set({ error: null });
    this.send({ t: "reload" });
  }
  back() {
    this.set({ error: null, badAddress: null });
    this.send({ t: "back" });
  }

  /** The page opens in the Chrome window on the board's computer. */
  toChrome() {
    this.send({ t: "chrome" });
  }

  show(on: boolean) {
    if (on === this.visible) return;
    this.visible = on;
    this.send({ t: "show", on });
    if (!on) return;
    if (this.unseen !== null) this.send({ t: "seen", n: this.unseen });
    this.unseen = null;
    // A phone ends connections of a page nobody looks at: no need to wait out the pause.
    if (this.state.link === "lost") this.connect(false);
  }

  hold(on: boolean) {
    if (on === this.held) return;
    this.held = on;
    this.send({ t: "hold", on });
  }

  answer(q: WebQuestion, ok: boolean, text?: string) {
    if (!this.send({ t: "answer", id: q.id, ok, ...(text === undefined ? {} : { text }) })) return;
    this.set({ questions: this.state.questions.filter((x) => x.id !== q.id) });
  }

  /** The board fills it in; nothing of the password comes here. */
  pickLogin(id: string) {
    this.closeLogins();
    this.send({ t: "login", id });
  }
  /** The list stays closed until the user goes to a field again: the same one may still be said to have moved. */
  closeLogins() {
    if (this.state.logins) this.closedList = this.state.logins.n;
    this.set({ logins: null });
  }
  answerSave(what: "save" | "no" | "never") {
    const { save } = this.state;
    if (!save || !this.send({ t: "save", id: save.id, do: what })) return;
    this.set({ save: null });
  }

  end() {
    this.over = true;
    this.send({ t: "end" });
    this.drop();
  }

  private drop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.sock;
    this.sock = null;
    s?.close();
  }

  private connect(fresh: boolean) {
    this.drop();
    if (this.over) return;
    if (fresh) { this.resume = null; this.tries = 0; }
    const lost = !fresh && this.state.link === "lost";
    this.set({ link: lost ? "lost" : "opening", ...(fresh ? { page: null, drawn: null, questions: [], field: null, logins: null, save: null, wait: null } : {}) });
    const s = (this.deps.socket ?? ((u: string) => new WebSocket(u)))(this.deps.socketUrl);
    s.binaryType = "arraybuffer";
    this.sock = s;
    this.head = null;
    s.onopen = () => {
      if (this.sock !== s) return;
      const going = this.resume && Date.now() < this.resume.until ? this.resume.id : null;
      if (!going) this.resume = null;
      this.send({ t: "start", ...(going ? { resume: going } : { url: this.target }), ...(this.browser ? { browser: this.browser } : {}), ...(this.deps.sign && !this.signed ? { sign: true as const } : {}), ...this.deps.size() });
    };
    s.onmessage = (e) => { if (this.sock === s) this.hear(e.data); };
    s.onclose = () => {
      if (this.sock !== s) return;
      this.sock = null;
      this.lost();
    };
  }

  private lost() {
    if (this.resume) this.resume.until = Math.min(this.resume.until, Date.now() + RESUME_MS);
    this.set({ link: "lost", wait: null });
    this.timer = setTimeout(() => this.connect(false), PAUSES[Math.min(this.tries++, PAUSES.length - 1)]);
  }

  private hear(data: unknown) {
    if (typeof data !== "string") {
      const head = this.head;
      this.head = null;
      if (head && data instanceof ArrayBuffer) void this.picture(head, data);
      return;
    }
    const m = readBoard(data);
    if (!m) return;
    switch (m.t) {
      case "wait": return this.set({ link: "on", wait: { by: m.by, place: m.place } });
      case "started":
        this.tries = 0;
        // A new page counts its pictures from the start again.
        if (this.resume?.id !== m.session) this.lastDrawn = this.closedList = -1;
        this.resume = { id: m.session, until: Infinity };
        this.set({ link: "on", wait: null, browser: m.browser, error: null, closed: null });
        if (!this.visible) this.send({ t: "show", on: false });
        if (this.held) this.send({ t: "hold", on: true });
        return;
      case "page": {
        const was = this.state.page;
        if (m.page.url) this.target = m.page.url;
        const moved = was?.url !== m.page.url;
        this.set({ page: m.page, ...(m.page.loading ? { error: null, badAddress: null } : {}), ...(moved ? { field: null, badAddress: null } : {}) });
        // Another page while commenting: that one is held still too.
        if (this.held && !m.page.loading && was && (moved || was.loading)) this.send({ t: "hold", on: true });
        return;
      }
      case "picture": this.head = m.head; return;
      case "field": return this.set({ field: m.field, fieldAt: this.state.fieldAt + 1 });
      case "logins": return this.set({ logins: m.logins?.n === this.closedList ? null : m.logins });
      case "save": return this.set({ save: m.save });
      case "question": return this.set({ questions: [...this.state.questions.filter((q) => q.id !== m.question.id), m.question] });
      case "gone": return this.set({ questions: this.state.questions.filter((q) => q.id !== m.id) });
      case "part": return this.deps.onPart(m);
      case "parts": return this.deps.onParts(m);
      case "note": return this.deps.onNote(m.text);
      case "error":
        if (m.code === "address") return this.set({ badAddress: m.text || "This address can't be opened." });
        // What "Try again" opens, also when the page before it still stands there.
        if (m.url) this.target = m.url;
        return this.set({ error: { code: m.code, text: m.text, share: m.share }, wait: null, field: null });
      case "chrome":
        this.resume = null;
        this.drop();
        this.signed = true;
        if (m.back) this.target = m.back;
        return this.set({ link: "off", chrome: { ...m, back: m.back || this.target }, page: null, drawn: null, questions: [], field: null, logins: null, save: null, wait: null, error: null });
      case "closed": {
        // Away for so long that the board closed the page: it opens again by itself.
        const back = this.state.link === "lost" && m.why === "ended" && !!this.resume;
        this.resume = null;
        if (back) return this.connect(true);
        this.drop();
        return this.set({ link: "off", closed: { why: m.why, text: m.text }, questions: [], field: null, logins: null, save: null, wait: null });
      }
    }
  }

  private async picture(head: PictureHead, bytes: ArrayBuffer) {
    const s = this.sock;
    if (head.n > this.lastDrawn) {
      const { page } = this.state;
      this.lastDrawn = head.n;
      // One that can't be drawn must not stop the next ones.
      const ok = await this.deps.draw(head, bytes).then(() => true, () => false);
      if (this.sock !== s) return;
      if (ok) {
        this.set({ drawn: head });
        if (head.sharp && this.held && page) this.deps.onSharp(head, bytes, page);
      }
    }
    if (this.visible) this.send({ t: "seen", n: head.n });
    else this.unseen = head.n;
  }
}
