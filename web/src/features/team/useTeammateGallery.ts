import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { TeammateGallery } from "../../lib/api/types/huddle";

/** The board's teammate gallery (its AIs with their models and efforts, the AI a new teammate gets, the entries);
 *  null while loading; `reload` fetches it again. A failed fetch leaves it null: cards then name models by id.
 *  An empty slug fetches nothing (a card already answered). */
export function useTeammateGallery(slug: string, reload: unknown = 0): TeammateGallery | null {
  const [g, setG] = useState<TeammateGallery | null>(null);
  useEffect(() => {
    let live = true;
    if (!slug) return;
    api.teammateGallery(slug).then((x) => live && setG(x), () => {});
    return () => {
      live = false;
    };
  }, [slug, reload]);
  return g;
}
