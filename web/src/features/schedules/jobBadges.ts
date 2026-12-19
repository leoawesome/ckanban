import { useEffect, useState } from "react";
import { api } from "../../lib/api";

type Badge = Awaited<ReturnType<typeof api.jobBadges>>[string];
export type BadgeReader = (id: string) => Promise<Badge | undefined>;

// Only mounted cards and the open drawer ask. Coalesce each render into
// batches of up to 50 ticket IDs, with one request in flight per reader.
export function badgeReader(slug: string): BadgeReader {
  const queue = new Map<string, ((badge?: Badge) => void)[]>();
  let pending = false;
  async function flush() {
    while (queue.size) {
      const batch = new Map<string, ((badge?: Badge) => void)[]>();
      for (const [id, callbacks] of queue) {
        batch.set(id, callbacks);
        queue.delete(id);
        if (batch.size === 50) break;
      }
      const data = await api.jobBadges(slug, [...batch.keys()]).catch(() => null);
      batch.forEach((callbacks, id) => callbacks.forEach(done => done(data?.[id])));
    }
    pending = false;
  }
  return id => new Promise(resolve => {
    if (!queue.has(id)) queue.set(id, []);
    queue.get(id)!.push(resolve);
    if (!pending) {
      pending = true;
      queueMicrotask(flush);
    }
  });
}

export function useBadge(read: BadgeReader | undefined, id: string) {
  const [value, set] = useState<{ id: string; badge?: Badge }>();
  useEffect(() => {
    let live = true;
    read?.(id).then(badge => { if (live) set({ id, badge }); });
    return () => { live = false; };
  }, [read, id]);
  return read && value?.id === id ? value.badge : undefined;
}
