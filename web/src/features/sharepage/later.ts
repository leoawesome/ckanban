// A part of the page that is loaded later. After a board update its file has another name, so a page that was open
// before (somebody waits to be let in) can't get it: it loads itself again, once.
import type { ComponentType } from "react";

type Part<P> = { default: ComponentType<P> };
const KEY = "ckanban.shareReloaded";
/** A second failure this soon after isn't an update. */
const AGAIN_MS = 30_000;

export async function laterPart<P>(load: () => Promise<Part<P>>, failed: ComponentType<P>, reload = () => location.reload(), store: Pick<Storage, "getItem" | "setItem"> = sessionStorage, now = Date.now()): Promise<Part<P>> {
  try {
    return await load();
  } catch {
    try {
      const last = store.getItem(KEY);
      if (last !== null && now - Number(last) < AGAIN_MS) return { default: failed };
      store.setItem(KEY, String(now));
    } catch {
      return { default: failed };
    }
    reload();
    return new Promise(() => {});
  }
}
