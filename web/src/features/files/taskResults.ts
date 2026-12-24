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

const MATES: Record<string, string> = { build: "Builder", test: "Tester", review: "Reviewer", explore: "Explorer", design: "Designer", fix: "Fixer" };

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
  if (next) return next.fromTeammate || null;
  if (ticket.teammateAt && ticket.teammateAt > at) return null;
  return ticket.teammate || null;
}

type Finished = ResultCard & { ticketId: string; at: string; title: string; summary: string; report: string | null };
type Update = { kind: string; wake?: string; text?: string; at?: string; copied?: boolean };
export type Delivery = { at: string; wake: string; summary: string; /** What the task noticed but left alone, as its update lists it. */ ideas?: string };

/** Between an update's report and the task's ideas (`left_alone`, rust/board/crates/data/src/families/plan.rs). */
const NOTICED = "; noticed but left alone: ";

/** Match only complete main_wake_prompt batches of finished_line events against visible cards.
 * No time/title guesses. A repeated task or repeated delivery is ambiguous. */
export function matchUpdates<T extends Finished, U extends Update>(cards: T[], entries: U[]) {
  const tasks = new Map<string, T | null>();
  for (const r of cards) tasks.set(r.ticketId, tasks.has(r.ticketId) ? null : r);
  const candidates = new Map<U, Map<T, Delivery>>();
  const claimed = new Set<T>(), ambiguous = new Set<T>();
  for (const e of entries) {
    if (e.kind !== "board" || e.copied || !e.text || !e.at || !e.wake) continue;
    const [head, ...lines] = e.text.split("\n");
    const n = lines.length;
    if (!n) continue;
    const group = head === n + (n === 1 ? " update" : " updates") + " from this group's tool tickets.";
    if (!group && head !== n + (n === 1 ? " update" : " updates") + " from your tool tickets.") continue;
    const subject = group ? "ticket in this group" : "tool ticket";
    if (e.wake !== (n === 1 ? "1 update from a " + subject : n + " updates from " + subject.replace("ticket", "tickets"))) continue;
    const batch = new Map<T, Delivery>();
    for (const line of lines) {
      const id = /^- finished: (\S+) /.exec(line)?.[1];
      const r = id && tasks.get(id);
      if (!r || batch.has(r) || !(Date.parse(e.at) >= Date.parse(r.at))) break;
      const outcome = r.outcome === "needs_input" ? "questions" : r.outcome;
      const verdict = r.kind === "test" && r.verdict ? "; verdict " + r.verdict : "";
      const prefix = '- finished: ' + id + ' "' + r.title + '"; outcome ' + outcome + verdict + '; summary: ';
      const suffix = "; report: " + (r.report || "no report");
      if (!line.startsWith(prefix)) break;
      const short = r.summary?.trim().replace(/\s+/g, " ") || "(none)";
      // The server clips cards at 600 UTF-16 units, but sends up to 1200 in updates.
      const clipped = r.summary?.length === 600 && short.endsWith("…");
      // The report ends the line or the task's ideas follow it. A line that can be read two ways isn't folded.
      const rest = line.slice(prefix.length);
      const reads: Delivery[] = [];
      for (let i = rest.indexOf(suffix); i >= 0; i = rest.indexOf(suffix, i + 1)) {
        const summary = rest.slice(0, i), after = rest.slice(i + suffix.length);
        const longer = clipped && summary.startsWith(short.slice(0, -1));
        if ((summary !== short && !longer) || (after && !after.startsWith(NOTICED))) continue;
        reads.push({ at: e.at, wake: e.wake, summary: longer ? summary : r.summary, ...(after ? { ideas: after.slice(NOTICED.length) } : {}) });
      }
      // Ideas that end like the line itself belong to another summary than this card's.
      if (reads.length !== 1 || reads[0].ideas?.endsWith(suffix)) break;
      batch.set(r, reads[0]);
    }
    if (batch.size !== n) continue;
    for (const r of batch.keys()) {
      if (claimed.has(r)) ambiguous.add(r);
      claimed.add(r);
    }
    candidates.set(e, batch);
  }
  const merged = new Set<U>(), deliveries = new Map<T, Delivery>();
  for (const [entry, batch] of candidates) {
    if ([...batch.keys()].some(r => ambiguous.has(r))) continue;
    merged.add(entry);
    for (const [r, delivery] of batch) deliveries.set(r, delivery);
  }
  return { merged, deliveries };
}
