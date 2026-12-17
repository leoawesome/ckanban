import type { DeskState } from "../desk/desk";

export interface DeskFrame {
  ticket: string;
  who: string | null;
  state: DeskState;
  ready: boolean;
  visitors: { handle: string; turn?: string; at: number }[];
  review?: string;
  closed?: string;
  result: boolean;
  since: number;
}

export interface Motion {
  frame: DeskFrame;
  latestTurn: number;
  latestRun: number;
  visitor?: string;
  pending?: string;
  delivered?: string;
  event?: string;
  seated?: boolean;
}

const asleep = (s: DeskState) => s === "resting" || s === "choose";

// Compare only committed frames of this open desk. A late roster, saved look or result
// isn't an arrival. Keep the event key through ordinary renders so CSS finishes once.
export function nextMotion(prev: Motion | undefined, frame: DeskFrame, opened: number, expired?: string): Motion {
  const old = prev?.frame;
  const { visitors, state, review, closed } = frame;
  const same = old?.ticket === frame.ticket && old.ready && frame.ready;
  const seated = !!same && !!old.who && !!frame.who && old.who !== frame.who;
  const before = same && !seated ? prev : undefined;
  const last = before?.frame;
  // One time per stream, so a stale snapshot followed by the same data
  // cannot bring back an old turn or wake the same run again.
  let latestTurn = before?.latestTurn ?? opened;
  let arrival: DeskFrame["visitors"][number] | undefined;
  for (const v of visitors) {
    if (!(v.at > latestTurn)) continue;
    latestTurn = v.at;
    if (v.turn && !last?.visitors.some(w => w.handle === v.handle && (!w.turn || v.turn === w.turn))) arrival = v;
  }
  const latestRun = Math.max(before?.latestRun ?? opened, state === "working" ? frame.since || 0 : 0);
  const visitor = arrival?.handle ?? visitors.find(v => v.handle === before?.visitor)?.handle ?? visitors[0]?.handle;
  const pending = !asleep(state) && closed && (last?.review === closed || before?.pending === closed) ? closed : undefined;
  const delivered = before?.delivered;
  const next: Motion = { frame, latestTurn, latestRun, visitor, pending, delivered, seated: seated || before?.seated };
  if (!before || !last) return next;
  if (asleep(state)) {
    next.event = asleep(last.state) ? before.event : "doze";
  } else if (pending && frame.result && expired !== pending && (delivered !== pending || before.event === "note")) {
    next.delivered = pending;
    next.event = "note";
  } else if (visitor) {
    if (arrival) next.event = "visit:" + arrival.turn;
    else if (visitor === before.visitor && before.event?.startsWith("visit:")) next.event = before.event;
  } else if (review && state === "meeting") {
    if (last.review === review && before.event === "review") next.event = "review";
    else if (!last.review && frame.since > opened) next.event = "review";
  } else if (state === "working" && (asleep(last.state) && frame.since > before.latestRun ||
    last.state === "working" && before.event === "wake" && frame.since === last.since)) {
    next.event = "wake";
  }
  return next;
}
