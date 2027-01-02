import type { SentMessage } from "./ticket";

export type ActivityKind = "look" | "finished" | "sent" | "scheduled" | "learned";
type Who = { bot: string | null; name: string | null; ai: string | null } | null;
export interface WorkingItem {
  profile: string; profileName: string; id: string | null; title: string; who: Who;
  state: "working" | "stuck" | "needs_you"; startedAt: string | null;
}
export interface ActivityRow {
  key: string;
  kinds: ActivityKind[];
  at: string;
  who: Who;
  board: string | null;
  boardName: string | null;
  title: string;
  text: string;
  outcome: "finished" | "failed" | "asked" | "blocked" | "limit" | "stopped" | "did" | "nothing" | "sent" | "learned";
  open: { to: "ticket"; board: string; id: string } | { to: "dreaming"; board: string | null; date: string } | { to: "here" };
  origin?: { kind: "look"; bot: string; name: string | null; how: "round" | "started" | "continued" }
    | { kind: "schedule" | "job"; id: string; name: string | null };
  via?: { id: string; title: string };
  message?: SentMessage;
  learned?: number;
  fold?: string;
}
export interface ActivityPage { rows: ActivityRow[]; before: string | null; missing: ActivityKind[] }
