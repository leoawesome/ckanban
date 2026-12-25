/**
 * The held pictures of pages with unsent comments: in this browser only (IndexedDB), one per page view, deleted once their
 * comments are sent or gone. A browser that can't keep them (a private window, a full disk) still sends the comments,
 * without the picture once the page was reloaded.
 */
import { api } from "../../lib/api";
import { MAX_ATTACHMENT_BYTES } from "../../lib/attachText";
import { browserStore, loadSaved, save } from "../../lib/drafts";
import { readComments } from "../files/commentStore";
import type { PartRect } from "../files/mockParts";
import { webComments, type View } from "./webMessage";

const DB = "ckanban-web-pictures", STORE = "pictures";
/** `width`: how wide the page was on the screen, so the numbers get their size. */
export interface Shot { bytes: ArrayBuffer; width: number }

let opening: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  return (opening ??= new Promise((yes) => {
    const no = () => { opening = null; yes(null); };
    try {
      if (typeof indexedDB === "undefined") return no();
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => {
        // Closed by the browser (the site's data was cleared): opened again the next time.
        r.result.onclose = () => { opening = null; };
        yes(r.result);
      };
      r.onerror = r.onblocked = no;
    } catch {
      no();
    }
  }));
}
async function run<T>(mode: IDBTransactionMode, ask: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const d = await db();
  if (!d) return null;
  return new Promise((yes) => {
    try {
      const t = d.transaction(STORE, mode), r = ask(t.objectStore(STORE));
      // Only a finished transaction is really saved: a full disk shows at its end.
      t.oncomplete = () => yes(r.result);
      t.onerror = t.onabort = () => yes(null);
    } catch {
      yes(null);
    }
  });
}

const id = (key: string, view: string) => `${key}\n${view}`;
/** Those the browser wouldn't keep: only this page has them. */
const here = new Map<string, Shot>();

export async function keepPicture(key: string, view: string, shot: Shot) {
  const at = id(key, view);
  here.set(at, shot);
  if (await run("readwrite", (s) => s.put(shot, at)) !== null) here.delete(at);
}

export async function readPicture(key: string, view: string): Promise<Shot | null> {
  const at = id(key, view);
  const got = here.get(at) ?? await run<Shot | undefined>("readonly", (s) => s.get(at));
  return got?.bytes instanceof ArrayBuffer ? got : null;
}

/** Deletes the pictures no unsent comment needs any more, of every ticket (also when `prune` dropped old comments). */
export async function dropUnused() {
  const used = (at: string) => {
    const [key, view] = at.split("\n");
    return webComments(readComments(key)).some((c) => c.view === view);
  };
  for (const at of here.keys()) if (!used(at)) here.delete(at);
  const all = await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys());
  for (const at of all ?? []) if (typeof at === "string" && !used(at)) await run("readwrite", (s) => s.delete(at));
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** The picture with an outline and a number at each part. Null when this browser can't draw it or it stays too big for the chat. */
export async function drawNumbers(shot: Shot, marks: { n: number; rect: PartRect }[], max = MAX_ATTACHMENT_BYTES): Promise<File | null> {
  try {
    const pic = await createImageBitmap(new Blob([shot.bytes], { type: "image/jpeg" }));
    for (let scale = 1; scale > 0.2; scale *= 0.7) {
      const c = document.createElement("canvas");
      c.width = Math.round(pic.width * scale);
      c.height = Math.round(pic.height * scale);
      const g = c.getContext("2d");
      if (!g) return null;
      g.drawImage(pic, 0, 0, c.width, c.height);
      const px = Math.max(1, pic.width / shot.width) * scale, r = 14 * px;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = `700 ${13 * px}px -apple-system, sans-serif`;
      for (const { rect } of marks) {
        g.strokeStyle = css("--pin");
        g.lineWidth = 2 * px;
        g.strokeRect(rect.x * c.width, rect.y * c.height, rect.w * c.width, rect.h * c.height);
      }
      for (const { n, rect } of marks) {
        const { x, y } = markAt(rect, c.width, c.height, r);
        g.beginPath();
        g.arc(x, y, r, 0, 2 * Math.PI);
        g.fillStyle = css("--pin");
        g.fill();
        g.lineWidth = 2 * px;
        g.strokeStyle = g.fillStyle = css("--on-color");
        g.stroke();
        g.fillText(String(n), x, y);
      }
      const out = await new Promise<Blob | null>((yes) => c.toBlob(yes, "image/jpeg", 0.88));
      if (!out) return null;
      if (out.size <= max) return new File([out], "page.jpg", { type: "image/jpeg" });
    }
  } catch { /* a picture that can't be read: the comments go without it */ }
  return null;
}

/** The middle of a part's number: its top left corner, whole inside the picture. */
export function markAt(rect: PartRect, w: number, h: number, r: number) {
  const inside = (v: number, max: number) => Math.max(r, Math.min(max - r, v));
  return { x: inside(rect.x * w, w), y: inside(rect.y * h, h) };
}

/**
 * Puts the views' numbered pictures on the board and says where each one is. The addresses are remembered until the message
 * is sent: a message tried again must be the same, word for word, or the chat would take it twice. A picture the board
 * doesn't take is left out.
 */
export async function uploadPictures(key: string, views: View[]): Promise<Map<string, string>> {
  const store = browserStore(), at = picturesKey(key);
  const before = loadSaved<Record<string, string>>(store, at) ?? {};
  const now: Record<string, string> = {}, out = new Map<string, string>();
  for (const v of views) {
    const marks = v.comments.map(({ n, rect }) => ({ n, rect }));
    const sum = `${v.id} ${JSON.stringify(marks)}`;
    let url = Object.hasOwn(before, sum) ? before[sum] : null;
    if (typeof url !== "string") {
      const shot = await readPicture(key, v.id);
      const file = shot && await drawNumbers(shot, marks);
      // The upload waits for a board that is away and tries again by itself; when it gives up, the comments go without it.
      if (file) url = await api.uploadAttachment(file).then((up) => up.url, () => null);
    }
    // "" remembers that it went without one.
    now[sum] = url ?? "";
    save(store, at, now);
    if (url) out.set(v.id, url);
  }
  return out;
}
export const picturesKey = (key: string) => `${key}|pictures`;
