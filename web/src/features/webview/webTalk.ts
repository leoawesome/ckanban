/**
 * What the browser window and the board say to each other over the WebSocket (no React or DOM, so it can be unit tested).
 * The page in the browser is untrusted and much of this carries its words: only the shapes below count, as plain text,
 * cut to a length. The board's side is described in the ticket's browser contract; the same names are used here.
 */
import { CK, MAX_COMMENTS, readFrame, rectOf, shown, type MockPart, type PartRect } from "../files/mockParts";

export interface WebPage {
  url: string;
  /** The address without anything that may be secret: the only one that is kept or sent to the chat. */
  share: string;
  title: string; loading: boolean;
  /** There is a page to go back to. */
  back: boolean;
  /** Served from this Mac. */
  local: boolean;
  /** Known to be signed in to this site here. */
  signedIn: boolean;
  /** This page can't be used here: Google's sign-in works only in a real Chrome window. */
  needs?: "google";
}
/** What has the cursor in the page. */
export interface WebField { kind: string; label: string; value: string; password: boolean; multiline: boolean; options: { label: string; disabled: boolean; selected: boolean }[] }
/** The saved logins for the field the user went to: names and sites, never a password. `at`: the field, in shares of the picture. */
export interface WebLogins { n: number; at: PartRect; site: string; account: boolean; list: { id: string; name: string; /** Where it was saved, when that is another address of the same site. */ site: string }[] }
/** "Save password?", or with `update` the new one of a saved login. `account`: it goes to the Google account. */
export interface WebSave { id: string; site: string; name: string; update: boolean; account: boolean }
export interface WebQuestion { id: string; kind: "confirm" | "alert" | "prompt" | "leave" | "window"; text: string; value: string }
export type ErrorCode = "address" | "silent" | "failed" | "browser" | "busy";
export interface PictureHead { n: number; w: number; h: number; sharp: boolean }
export interface Wait { by: { title: string; board: string } | null; place: number }

export type FromBoard =
  | ({ t: "wait" } & Wait)
  | { t: "started"; session: string; browser: { id: string; name: string } }
  | { t: "page"; page: WebPage }
  | { t: "picture"; head: PictureHead }
  | { t: "field"; field: WebField | null }
  | { t: "logins"; logins: WebLogins | null }
  | { t: "save"; save: WebSave | null }
  | { t: "question"; question: WebQuestion }
  | { t: "gone"; id: string }
  | { t: "part"; part: MockPart | null; rect: PartRect | null }
  | { t: "parts"; found: Map<string, PartRect>; missing: string[]; moved: { id: string; selector: string }[] }
  | { t: "error"; code: ErrorCode; text: string; url: string; share: string }
  | { t: "note"; text: string }
  | { t: "closed"; why: ClosedWhy; text: string }
  /** Chrome window was pressed: the page is over here. `back`: the page to open here once that window closed. */
  | ({ t: "chrome" } & InChrome);

/** "done": the sign-in in it is over. */
export type ClosedWhy = "idle" | "browser" | "ended" | "done";
/** "queued": the window opens once the task that uses the browser is done. */
export interface InChrome { state: "open" | "queued" | "failed"; text: string; back: string }

export interface ViewSize { w: number; h: number; dpr: number; phone: boolean }
export type Key = { key: string; shift?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean };
type Point = { x: number; y: number };
export type ToBoard =
  | ({ t: "start"; url?: string; resume?: string; browser?: string; /** A sign-in: tasks wait for it. */ sign?: true } & ViewSize)
  | { t: "go"; url: string }
  | { t: "back" | "reload" | "end" | "chrome" }
  | ({ t: "size" } & ViewSize)
  | { t: "show" | "hold"; on: boolean }
  | { t: "seen"; n: number }
  | ({ t: "tap"; count?: number; button?: "right" | "middle" } & Point)
  | ({ t: "move" | "pick" } & Point)
  | { t: "drag"; from: Point; to: Point }
  | ({ t: "scroll"; dx: number; dy: number } & Point)
  | { t: "text" | "fill"; text: string }
  | ({ t: "key" } & Key)
  | { t: "choose"; index: number }
  | { t: "answer"; id: string; ok: boolean; text?: string }
  | { t: "login"; id: string }
  | { t: "save"; id: string; do: "save" | "no" | "never" }
  | { t: "find"; parts: { id: string; selector: string; key: string }[] };

/** The most characters one `text` message may carry. */
export const MAX_TEXT = 2000;
const MAX_LINE = 300, MAX_URL = 4000, MAX_VALUE = 100_000, MAX_OPTIONS = 2000, MAX_LOGINS = 100;

const line = (v: unknown, max = MAX_LINE) => shown(v, max) ?? "";
/** Text of the page that may have several lines (a question's words). */
const lines = (v: unknown, max: number) => (typeof v === "string" ? v : "").slice(0, max * 2).split("\n").map((l) => line(l, max)).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const num = (v: unknown, or = 0) => (typeof v === "number" && Number.isFinite(v) ? v : or);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | null => all.find((x) => x === v) ?? null;

/** The address of a web page as the browser would write it, or null. Never with a name and password in it. */
export function cleanUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > MAX_URL) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = u.password = "";
    return u.href;
  } catch {
    return null;
  }
}

/** "localhost:5173/cart": an address as people read it. */
export function shortUrl(url: string): string {
  const u = cleanUrl(url);
  if (!u) return "";
  const { host, pathname, search, hash } = new URL(u);
  return `${host.replace(/^www\./, "")}${pathname === "/" && !search && !hash ? "" : pathname}${search}${hash}`;
}

/** A message of the board; null when it isn't one this page knows. */
export function readBoard(data: string): FromBoard | null {
  let m: any;
  try { m = JSON.parse(data); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  switch (m.t) {
    case "wait":
      return { t: "wait", by: m.by && typeof m.by === "object" ? { title: line(m.by.title), board: line(m.by.board) } : null, place: num(m.place) };
    case "started":
      return typeof m.session === "string" ? { t: "started", session: m.session, browser: { id: String(m.browser?.id ?? ""), name: line(m.browser?.name) } } : null;
    case "page":
      return { t: "page", page: { url: cleanUrl(m.url) ?? "", share: cleanUrl(m.share) ?? "", title: line(m.title), loading: m.loading === true, back: m.back === true, local: m.local === true, signedIn: m.signedIn === true, ...(m.needs === "google" ? { needs: "google" as const } : {}) } };
    case "picture":
      return num(m.w) > 0 && num(m.h) > 0 ? { t: "picture", head: { n: num(m.n), w: m.w, h: m.h, sharp: m.sharp === true } } : null;
    case "field": {
      const f = m.field;
      if (!f || typeof f !== "object") return { t: "field", field: null };
      const password = f.password === true || f.kind === "password";
      return { t: "field", field: {
        kind: line(f.kind, 40) || "text", label: line(f.label, 120), password, multiline: f.multiline === true,
        // A list's options come as words, or as words with more about them.
        options: (Array.isArray(f.options) ? f.options : []).slice(0, MAX_OPTIONS).map((o: any) => ({ label: line(typeof o === "string" ? o : o?.label ?? o?.text), disabled: o?.disabled === true, selected: o?.selected === true })),
        value: password || typeof f.value !== "string" ? "" : f.value.slice(0, MAX_VALUE),
      } };
    }
    case "logins": {
      const at = rectOf(m.rect);
      const list = (Array.isArray(m.list) ? m.list : []).slice(0, MAX_LOGINS).filter((l: any) => typeof l?.id === "string").map((l: any) => ({ id: l.id as string, name: line(l.name), site: line(l.site) }));
      return { t: "logins", logins: at && list.length ? { n: num(m.n), at, site: line(m.site), account: m.account === true, list } : null };
    }
    case "save":
      return { t: "save", save: typeof m.id === "string" ? { id: m.id, site: line(m.site), name: line(m.name), update: m.update === true, account: m.account === true } : null };
    case "question": {
      const kind = oneOf(m.kind, ["confirm", "alert", "prompt", "leave", "window"]);
      return kind && (typeof m.id === "string" || typeof m.id === "number") ? { t: "question", question: { id: m.id as string, kind, text: lines(m.text, 2000), value: typeof m.value === "string" ? m.value.slice(0, MAX_TEXT) : "" } } : null;
    }
    // That question is over without an answer.
    case "gone":
      return { t: "gone", id: String(m.id ?? "") };
    case "part": {
      // The same checks as for a part of a mockup in its sealed frame.
      const got = m.part ? readFrame({ ck: CK, type: "pick", part: m.part, rect: m.rect }) : null;
      return got?.type === "pick" ? { t: "part", part: got.part, rect: got.rect } : { t: "part", part: null, rect: null };
    }
    case "parts": {
      const got = readFrame({ ck: CK, type: "parts", missing: m.missing ?? [], moved: m.moved ?? [] });
      if (got?.type !== "parts") return null;
      const found = new Map<string, PartRect>();
      for (const f of (Array.isArray(m.found) ? m.found : []).slice(0, MAX_COMMENTS)) {
        const rect = rectOf(f?.rect);
        if (rect && typeof f.id === "string") found.set(f.id, rect);
      }
      return { t: "parts", found, missing: got.missing, moved: got.moved };
    }
    case "error": {
      const code = oneOf(m.code, ["address", "silent", "failed", "browser", "busy"]);
      return { t: "error", code: code ?? "failed", text: line(m.text), url: cleanUrl(m.url) ?? "", share: cleanUrl(m.share) ?? "" };
    }
    case "note":
      return line(m.text) ? { t: "note", text: line(m.text) } : null;
    case "closed":
      return { t: "closed", why: oneOf(m.why, ["idle", "browser", "ended", "done"]) ?? "ended", text: line(m.text) };
    case "chrome":
      return { t: "chrome", state: oneOf(m.state, ["open", "queued"]) ?? "failed", text: line(m.text), back: cleanUrl(m.back) ?? "" };
  }
  return null;
}

/** Typed or pasted words in pieces the board takes, never cutting a character (an emoji) in two. */
export function textPieces(text: string, max = MAX_TEXT): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + max);
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

const NAMED = new Set(["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
/** Letters that do something in a page with ⌘ or Ctrl. The others (⌘R, ⌘T, ⌘W…) stay the user's own browser's. */
const WITH_MOD = new Set(["a", "b", "c", "f", "i", "k", "s", "u", "x", "y", "z"]);

/** The `key` message for a key press, or null when it isn't one the page gets this way (letters come as `text`). */
export function keyFor(e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }): Key | null {
  const mod = e.ctrlKey || e.metaKey;
  if (!NAMED.has(e.key) && !(mod && WITH_MOD.has(e.key.toLowerCase()))) return null;
  return { key: e.key, ...(e.shiftKey ? { shift: true } : {}), ...(e.altKey ? { alt: true } : {}), ...(e.ctrlKey ? { ctrl: true } : {}), ...(e.metaKey ? { meta: true } : {}) };
}
