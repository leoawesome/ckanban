// The board's teammates (GET /teammates): the default one, what each runs on and whether it can work now. Asked for
// the board shown, again when something that changes the answer happened, and when the page is looked at again.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe } from "../lib/api";
import type { Teammates } from "../lib/api/types/huddle";

/** null while loading, and when the server has no such list (an older one). An empty slug asks nothing. */
export function useTeammates(slug: string | null | undefined): { mates: Teammates | null; reload: () => Promise<void> } {
  const [got, setGot] = useState<{ slug: string; mates: Teammates } | null>(null);
  const asked = useRef(0);
  const reload = useCallback(async () => {
    if (!slug) return;
    const n = ++asked.current;
    try {
      const mates = await api.teammates(slug);
      if (n === asked.current && Array.isArray(mates?.teammates)) setGot({ slug, mates });
    } catch {} // keep what is shown
  }, [slug]);
  useEffect(() => {
    if (!slug) return;
    void reload();
    const offReconnect = onReconnect(() => void reload());
    const off = subscribe((e) => {
      if (e.type === "core-agent.updated" || (e.type === "profile.updated" && e.slug === slug) || e.type === "claude-signin.updated" || e.type === "claude-accounts.updated") void reload();
    });
    const onSee = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onSee);
    return () => {
      asked.current++;
      off();
      offReconnect();
      document.removeEventListener("visibilitychange", onSee);
    };
  }, [slug, reload]);
  return { mates: got && got.slug === slug ? got.mates : null, reload };
}
