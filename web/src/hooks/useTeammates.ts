// The board's teammates (GET /teammates): the default one, what each runs on and whether it can work now. Asked for
// the board shown, again when something that changes the answer happened, and when the page is looked at again. While a
// board has no list yet, a failed ask is made again by itself.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe } from "../lib/api";
import type { Teammates } from "../lib/api/types/huddle";

/** Without a list: asked again this long after the first failure, then after each later one. */
const AGAIN_FIRST_MS = 5_000, AGAIN_MS = 15_000;

/** null while loading, and when the server has no such list (an older one). An empty slug asks nothing. */
export function useTeammates(slug: string | null | undefined) {
  const [got, setGot] = useState<{ slug: string; mates: Teammates } | null>(null);
  const [failure, setFailure] = useState<{ slug: string; message: string } | null>(null);
  const asked = useRef(0);
  const currentSlug = useRef(slug);
  /** `has`: this board's list came once. `fails`: refusals before that. */
  const wait = useRef<{ has: boolean; fails: number; timer?: ReturnType<typeof setTimeout> }>({ has: false, fails: 0 });
  const read = useCallback(async (retry: boolean) => {
    if (!slug || slug !== currentSlug.current) return;
    if (retry) setFailure(null);
    const n = ++asked.current;
    const w = wait.current;
    clearTimeout(w.timer);
    try {
      const mates = await api.teammates(slug);
      if (n !== asked.current) return;
      if (!Array.isArray(mates?.teammates)) throw new Error("Teammate list unavailable.");
      w.has = true;
      setGot({ slug, mates });
      setFailure(null);
    } catch (e) {
      if (n !== asked.current) return;
      setFailure({ slug, message: (e instanceof Error && e.message) || "Teammate list unavailable." });
      // A 404 is an older server without the list. A hidden page asks when it is looked at again (onSee below).
      if (w.has || (e as { status?: number } | null)?.status === 404) return;
      w.timer = setTimeout(() => { if (document.visibilityState === "visible") void read(false); }, w.fails++ ? AGAIN_MS : AGAIN_FIRST_MS);
    }
  }, [slug]);
  const reload = useCallback(() => read(false), [read]);
  useEffect(() => {
    currentSlug.current = slug;
    if (!slug) return;
    const w = wait.current = { has: false, fails: 0 } as typeof wait.current;
    void reload();
    const offReconnect = onReconnect(() => void reload());
    const off = subscribe((e) => {
      if (e.type === "core-agent.updated" || (e.type === "profile.updated" && e.slug === slug) || e.type === "claude-signin.updated" || e.type === "claude-accounts.updated") void reload();
    });
    const onSee = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onSee);
    return () => {
      currentSlug.current = null;
      asked.current++;
      clearTimeout(w.timer);
      off();
      offReconnect();
      document.removeEventListener("visibilitychange", onSee);
    };
  }, [slug, reload]);
  return {
    mates: got && got.slug === slug ? got.mates : null,
    reload,
    error: failure && failure.slug === slug ? failure.message : null,
    retry: () => read(true),
  };
}
