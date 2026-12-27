import { useCallback, useEffect, useRef, useState } from "react";
import { api, onReconnect, subscribe, type Suggestions } from "../../lib/api";

/**
 * What the night suggests on this board (contracts/api.md, "Suggested work"), null until it is known. `put` shows an
 * answer's own result at once. A board that can't say (an older one, no connection) shows no suggestions and no error.
 */
export function useSuggestions(slug: string | null) {
  const [got, setGot] = useState<{ slug: string; value: Suggestions } | null>(null);
  // Counts up, so an answer that comes late never replaces a newer one.
  const latest = useRef(0);
  const put = useCallback((at: string, value: Suggestions) => { latest.current++; setGot({ slug: at, value }); }, []);
  const load = useCallback(async () => {
    if (!slug) return;
    const mine = ++latest.current;
    const value = await api.suggestions(slug).catch(() => null);
    if (value && mine === latest.current) setGot({ slug, value });
  }, [slug]);
  useEffect(() => {
    void load();
    const off = [subscribe((e) => { if (e.type === "suggestions.updated" && e.profile === slug) void load(); }), onReconnect(() => void load())];
    return () => { latest.current++; off.forEach((f) => f()); };
  }, [load, slug]);
  return { value: got && got.slug === slug ? got.value : null, put, load };
}
