// The board's teammates (GET /teammates): the default one, what each runs on and whether it can work now. Asked for
// the board shown, again when something that changes the answer happened, and when the page is looked at again.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe } from "../lib/api";
import type { Teammates } from "../lib/api/types/huddle";

/** null while loading, and when the server has no such list (an older one). An empty slug asks nothing. */
export function useTeammates(slug: string | null | undefined) {
  const [got, setGot] = useState<{ slug: string; mates: Teammates } | null>(null);
  const [failure, setFailure] = useState<{ slug: string; message: string } | null>(null);
  const asked = useRef(0);
  const currentSlug = useRef(slug);
  const read = useCallback(async (retry: boolean) => {
    if (!slug || slug !== currentSlug.current) return;
    if (retry) setFailure(null);
    const n = ++asked.current;
    try {
      const mates = await api.teammates(slug);
      if (n !== asked.current) return;
      if (!Array.isArray(mates?.teammates)) throw new Error("Teammate list unavailable.");
      setGot({ slug, mates });
      setFailure(null);
    } catch (e) {
      if (n === asked.current) setFailure({ slug, message: (e instanceof Error && e.message) || "Teammate list unavailable." });
    }
  }, [slug]);
  const reload = useCallback(() => read(false), [read]);
  useEffect(() => {
    currentSlug.current = slug;
    if (!slug) return;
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
