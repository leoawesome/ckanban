import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import type { TeammateGallery } from "../../lib/api/types/huddle";

/** Both setup forms are keyed by board. A newer read wins even when sign-in events overlap. */
export function useSetupGallery(slug: string) {
  const [gallery, setGallery] = useState<TeammateGallery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    setError(null);
    try {
      const result = await api.teammateGallery(slug);
      if (request === latest.current) setGallery(result);
    } catch (e) {
      if (request === latest.current) setError((e instanceof Error && e.message) || "Couldn't load the gallery.");
    }
  }, [slug]);
  useEffect(() => { void load(); }, [load]);
  return { gallery, error, load };
}
