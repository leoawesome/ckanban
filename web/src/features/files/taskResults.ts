import { aliasLabel, usedVersion } from "../../lib/models";
import { aboutPct } from "../../lib/plan";

/** Plain helpers for task results in a chat (ResultCardView.tsx draws them). No browser imports (root tsc checks the test). */

/** The fields of `ResultCard` (lib/api/types/files.ts) these helpers read. */
type ResultCard = {
  outcome: string;
  kind?: string | null;
  verdict?: "passed" | "problem" | null;
  model?: string | null;
  costUsd?: number | null;
  folderFiles?: number | null;
};

/** Short model name for the meta line ("Opus 5.5"). */
export function modelLabel(m: string | null | undefined): string | null {
  if (!m) return null;
  const alias = aliasLabel(m);
  if (alias) return alias;
  const x = /claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i.exec(m);
  if (x) return `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}`;
  return m.length > 24 ? null : m[0].toUpperCase() + m.slice(1);
}

/**
 * What the result's chip says. tone "done": it went well (one row in the team message); "fail" (red) and "ask" (amber,
 * a question) need the user, so they get their own message, open.
 */
export function resultBadge(r: Pick<ResultCard, "outcome" | "verdict" | "kind">): { text: string; tone: "done" | "fail" | "ask" } {
  if (r.outcome === "done") return r.kind === "test" && r.verdict === "problem" ? { text: "Found a problem", tone: "fail" } : { text: r.kind === "test" ? "Passed" : "Done", tone: "done" };
  if (r.outcome === "needs_input") return { text: "Has a question", tone: "ask" };
  if (r.outcome === "blocked") return { text: "Blocked", tone: "fail" };
  if (r.outcome === "limit") return { text: "Hit the limit", tone: "fail" };
  return { text: "Failed", tone: "fail" };
}

const MATES: Record<string, string> = { build: "Builder", test: "Tester", review: "Reviewer", explore: "Explorer", fix: "Fixer" };

/** The teammate a task kind is: its name and colour key (`k-<key>` in styles.css). Unknown or none: a grey "Task". */
export function mateOf(kind: string | null | undefined): { key: string; name: string } {
  return kind && Object.hasOwn(MATES, kind) ? { key: kind, name: MATES[kind] } : { key: "task", name: "Task" };
}

/** The meta line of an opened result: "Builder · Opus 5.5 · about 2% · Changed 3 files in your folder" (who: the
 * teammate; `rate`: % of the 5-hour window per dollar, null leaves the share out). */
export function resultMeta(r: Pick<ResultCard, "model" | "costUsd" | "folderFiles">, who?: string, rate: number | null = null): string {
  return [
    who ?? null,
    modelLabel(r.model),
    usedVersion(r.model)?.isNew ? "new version" : null,
    r.costUsd ? aboutPct(r.costUsd, rate) : null,
    r.folderFiles ? `Changed ${r.folderFiles} file${r.folderFiles === 1 ? "" : "s"} in your folder` : null,
  ].filter(Boolean).join(" · ");
}

/** Splits the results of one place in the chat: those that went well share the team message, the rest stand alone. */
export function splitResults<T extends Pick<ResultCard, "outcome" | "verdict" | "kind">>(rs: readonly T[]): { good: T[]; attention: T[] } {
  const good: T[] = [], attention: T[] = [];
  for (const r of rs) (resultBadge(r).tone === "done" ? good : attention).push(r);
  return { good, attention };
}

type AuthorTicket = {
  teammate?: string | null;
  teammateAt?: string | null;
  provider?: string | null;
  earlierSessions?: { handoff?: { at: string; from: string; fromTeammate?: string | null } | null }[];
};

/** The first handoff after the result names the outgoing author, even between teammates on the same AI. */
export function authorOf(at: string, ticket?: AuthorTicket): string | null {
  if (!ticket || !at) return null;
  const next = ticket.earlierSessions?.find((s) => s.handoff && s.handoff.at > at)?.handoff;
  if (next) return next.fromTeammate || next.from || null;
  if (ticket.teammateAt && ticket.teammateAt > at) return null;
  return ticket.teammate || ticket.provider || null;
}
