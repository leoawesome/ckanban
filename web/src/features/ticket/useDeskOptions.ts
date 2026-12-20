// Who could sit at a ticket's desk (GET .../desk/options), shared by the strip, the sheets and the faces over the
// message box: asked for when one of them needs it, reused for a short while, and asked again when the desk changes.
import { useEffect, useState } from "react";
import { api, type Ticket } from "../../lib/api";
import type { DeskOptions } from "../../lib/api/types/desk";

const FRESH_MS = 20_000;
/** The last few tickets' answers: the bar, a sheet and the box of one ticket ask at about the same time. */
const kept = new Map<string, { key: string; at: number; ask: Promise<DeskOptions> }>();
const MAX_KEPT = 8;

function ask(slug: string, id: string, key: string): Promise<DeskOptions> {
  const k = `${slug}/${id}`, have = kept.get(k);
  if (have && have.key === key && Date.now() - have.at < FRESH_MS) return have.ask;
  const p = api.deskOptions(slug, id).then(data => {
    const options = data.options.filter(o => o.kind !== "ai");
    const ids = new Set(options.map(o => o.who));
    return { ...data, options, likely: data.likely && ids.has(data.likely) ? data.likely : null,
      resting: (data.resting ?? []).map(r => ({ ...r, who: r.who.filter(id => ids.has(id) || id === data.who) })).filter(r => r.who.length) };
  });
  kept.delete(k);
  kept.set(k, { key, at: Date.now(), ask: p });
  p.catch(() => { if (kept.get(k)?.ask === p) kept.delete(k); });
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  return p;
}

/** Null while it loads, when `on` is false, and when it can't be read (`error` says why). Keeps the last answer while asking again. */
export function useDeskOptions(slug: string, ticket: Ticket, on: boolean): { options: DeskOptions | null; error: string | null } {
  const d = ticket.desk;
  const key = [d?.who, d?.state, d?.restsTill, !!ticket.running, ticket.provider, ticket.teammate].join("|");
  const [got, setGot] = useState<{ id: string; options: DeskOptions | null; error: string | null }>({ id: ticket.id, options: null, error: null });
  useEffect(() => {
    if (!on) return;
    let live = true;
    ask(slug, ticket.id, key).then(
      (options) => live && setGot({ id: ticket.id, options, error: null }),
      (e: Error) => live && setGot((g) => ({ id: ticket.id, options: g.id === ticket.id ? g.options : null, error: e.message })),
    );
    return () => { live = false; };
  }, [slug, ticket.id, on, key]);
  return on && got.id === ticket.id ? got : { options: null, error: null };
}
