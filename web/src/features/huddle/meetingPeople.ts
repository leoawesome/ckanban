// Who is in a meeting, as the desk shows it, and the answer of a finished one.
import { useEffect, useState } from "react";
import { api, type Huddle, type HuddleParticipant, type MeetingResult } from "../../lib/api";

export interface Seat { botId?: string; gone?: boolean; handle: string; ai: string | null; done: boolean; working: boolean; resting: boolean; doing: string | null }

const seat = (p: HuddleParticipant): Seat => {
  const done = p.status === "done";
  return { botId: p.botId, gone: !!p.gone, handle: p.handle, ai: p.ai?.now.provider ?? p.provider ?? null, done, working: p.status === "working", resting: p.status === "paused", doing: p.doing ?? (done ? null : p.statusReason ?? null) };
};

/** The helpers in the meeting, the one who runs it first; the user and the desk's own AI aren't listed. */
export const seatsIn = (h: Huddle): Seat[] => h.participants.filter((p) => p.kind === "agent").map(seat);

/** Finished meetings' answers, asked for once each: they never change. */
const kept = new Map<string, MeetingResult | null>();
const MAX_KEPT = 20;

/** The closed meeting's one list; null while it loads, for an open one, and when it has none. */
export function useMeetingResult(slug: string, h: Huddle | null): MeetingResult | null {
  const id = h && h.status === "closed" && !h.cancelledAt ? `${slug}/${h.id}` : null;
  const [, drawn] = useState(0);
  useEffect(() => {
    if (!id || !h || kept.has(id)) return;
    let live = true;
    api.huddle(slug, h.id, { limit: 1 }).then((r) => {
      kept.set(id, r.result ?? null);
      while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
      if (live) drawn((n) => n + 1);
    }, () => {});
    return () => { live = false; };
  }, [id]);
  return id ? kept.get(id) ?? null : null;
}
