// Looks this device allowed to run (contracts/looks.md "Looks that aren't built in"). In Chrome a look that tries to
// leave its page can still send what it shows to the internet before the lock stops it, and nothing in the page can
// prevent that. So a look that isn't built in runs only after the user taps Use it in a note over the plain board, and
// that answer holds only for the exact page they allowed: a look whose page changed (a Claude run can replace a look)
// asks again. Built-in looks ship with the app and never ask.
//
// Kept in this browser only (localStorage `ckanban.lookAllowed`): a list of { key, hash } with the look's key
// ("user:<id>") and a SHA-256 of its page. Taking this file out (and its few callers, listed in README.md) leaves only
// that one key behind, which nothing else reads.
import { sha256Hex } from "./sha256";

const STORE = "ckanban.lookAllowed";
/** The most looks remembered. A device rarely uses more than a few; past this the oldest answer is dropped (that look
 *  just asks again), so the list can't grow without end as looks come and go. */
export const MAX_ALLOWED = 20;
const KEY = /^user:[a-z0-9][a-z0-9_-]{0,47}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;

type Entry = { key: string; hash: string };

function readAll(): Entry[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((e): e is Entry => !!e && typeof e === "object" && KEY.test((e as Entry).key) && HASH.test((e as Entry).hash))
      .slice(-MAX_ALLOWED);
  } catch {
    return [];
  }
}
function writeAll(list: Entry[]) {
  try { localStorage.setItem(STORE, JSON.stringify(list.slice(-MAX_ALLOWED))); } catch {}
}

/** Which hash `hashPage` used on this page: the browser's own (crypto.subtle, only on https or localhost) or the
 *  built-in copy of the same SHA-256 (sha256.ts) on plain http, as when a phone opens the board by the Mac's address.
 *  Both give the same answer, so a look allowed one way counts the other. */
export function hashKind(): "subtle" | "builtin" {
  return typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function" ? "subtle" : "builtin";
}

/** The page's fingerprint: "sha256:<hex>" of its html as UTF-8. */
export async function hashPage(html: string): Promise<string> {
  const bytes = new TextEncoder().encode(html);
  if (hashKind() === "subtle") {
    try {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return "sha256:" + Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {}
  }
  return "sha256:" + sha256Hex(bytes);
}

/** Whether look `key` may run with the page whose hash is `hash`: "yes" (allowed, same page), "new" (never allowed on
 *  this device) or "changed" (allowed before, but its page is different now). Only `user:` keys are ever asked about;
 *  anything else gets "new", so a key that isn't a user look's can't be let through by mistake. */
export function allowedState(key: string, hash: string): "yes" | "new" | "changed" {
  if (!KEY.test(key)) return "new";
  const e = readAll().find((x) => x.key === key);
  if (!e) return "new";
  return e.hash === hash ? "yes" : "changed";
}

/** The user tapped Use it: look `key` with this exact page may run on this device. */
export function allowLook(key: string, hash: string) {
  if (!KEY.test(key) || !HASH.test(hash)) return;
  writeAll([...readAll().filter((x) => x.key !== key), { key, hash }]);
}

/** Look `key` is no longer allowed (switched off for trying to leave): it asks again when picked. */
export function disallowLook(key: string) {
  const list = readAll();
  if (list.some((x) => x.key === key)) writeAll(list.filter((x) => x.key !== key));
}
