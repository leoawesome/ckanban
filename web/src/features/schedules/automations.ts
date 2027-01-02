// Pure helpers for the Automations dialog and the For automations tab of Connections (tested in web/src/features/schedules/automations.test.ts).
import type { AutomationProposal, Loop, LoopColumn, LoopSeenItem, Pass } from "./automationTypes";

/** What boardCell needs of a Connections server (api.ts McpServer; not imported, so tests can load this file). */
type ClaudeServer = { name: string; scope: "user" | "local" | "project" | "claude.ai" | "board" | "other"; transport: "stdio" | "http" | "sse" | null };

export const COLUMN_LABEL: Record<LoopColumn, string> = { backlog: "Backlog", planning: "Planning", ready: "Ready" };

/** One line under each "New tickets go to" choice. */
export const COLUMN_MEANING: Record<LoopColumn, string> = {
  backlog: "You look at them and start the ones you want.",
  planning: "Your teammate opens a chat on each one and waits for you.",
  ready: "Your teammate starts working on each one right away.",
};

export const EVERY_CHOICES = [5, 15, 60];

export function hasCommand(script: string): boolean {
  return script.split(/\r?\n/).some(line => {
    const text = line.trim();
    return text !== "" && !text.startsWith("#");
  });
}

/** Why Save is greyed out, in plain words (null: it can be saved). */
export function saveBlocker(f: { name: string; script: string; openedScript?: string; column: LoopColumn; autoStart: boolean }): string | null {
  const named = !!f.name.trim();
  const add = named ? "Add" : "Give it a name and add";
  if (!f.script.trim()) return `${add} a check script under How it checks to save it.`;
  if (f.script !== f.openedScript && !hasCommand(f.script))
    return `${add} a command under How it checks to save it. Lines starting with # don't run.`;
  if (!named) return "Give it a name to save it.";
  if (f.column !== "backlog" && !f.autoStart) return `Tick "Let the work start by itself" in Settings, or pick Backlog, to save it.`;
  return null;
}

/** The last check's items in the groups the Last check tab shows: new, added, waiting and skipped in full, the rest folded. */
export function groupLastItems(items: LoopSeenItem[]): { shown: LoopSeenItem[]; first: LoopSeenItem[]; seen: LoopSeenItem[] } {
  return {
    shown: items.filter((i) => i.state === "new" || i.state === "added" || i.state === "waiting" || i.state === "skipped"),
    first: items.filter((i) => i.state === "first"),
    seen: items.filter((i) => i.state === "seen"),
  };
}

export function everyLabel(min: number): string {
  if (min % 60 === 0) return min === 60 ? "hour" : `${min / 60} hours`;
  return `${min} min`;
}

/** Opens an automation on its board, from an alert or a notification (App.tsx takes it off the address again). */
export const automationHash = (board: string, loopId: string) => `#/${encodeURIComponent(board)}?automation=${encodeURIComponent(loopId)}`;

/** The automation such an address asks for. */
export function automationInHash(hash: string): string | null {
  return /^#\/[^/?~][^/?]*\?/.test(hash) ? new URLSearchParams(hash.slice(hash.indexOf("?") + 1)).get("automation") || null : null;
}

/** Whether a save would run the script with a connection or key it didn't have before (a saved automation only). */
export const addsPass = (saved: string[] | undefined, now: string[]): boolean => !!saved && now.some((id) => !saved.includes(id));

/** The badge in the list: whether it runs, and if not, the short reason. */
export function loopStatus(l: Pick<Loop, "enabled" | "state" | "lastError">): { label: string; tone: string } {
  if (l.state === "unsupported") return { label: "Not supported", tone: "stopped" };
  if (l.state === "needs_connection") return { label: "Needs connecting", tone: "blocked" };
  if (l.state === "script_changed") return { label: "Review script", tone: "blocked" };
  if (!l.enabled) return { label: "Off", tone: "stopped" };
  if (l.lastError) return { label: "Failing", tone: "err" };
  return { label: "On", tone: "ok" };
}

/** The line under the name in the list. */
export function loopSubtitle(l: Pick<Loop, "everyMinutes" | "enabled" | "lastError" | "lastFailure" | "lastCheckedAt" | "state" | "problems">, ago: (iso: string) => string): string {
  if (l.state !== "ok") return l.problems[0] ?? "";
  if (!l.enabled) return `every ${everyLabel(l.everyMinutes)}`;
  if (l.lastError) return l.lastError;
  return `every ${everyLabel(l.everyMinutes)}${l.lastCheckedAt ? ` · checked ${ago(l.lastCheckedAt)}` : " · not checked yet"}${l.lastFailure ? ` · last failed ${ago(l.lastFailure.at)}` : ""}`;
}

/** What a server's card shows on the For automations tab of Connections. */
export type BoardCell =
  | { kind: "ok"; pass: Pass }
  | { kind: "connect"; pass: Pass | null; how: "local" | "mcp" }
  | { kind: "none"; why: string };

/** The For automations card for a Claude server: its linked pass, a Connect button, or a dash with the reason. */
export function boardCell(s: ClaudeServer, passes: Pass[]): BoardCell {
  const pass = passes.find((p) => p.claudeName === s.name) ?? null;
  if (pass?.status === "connected") return { kind: "ok", pass };
  if (s.scope === "claude.ai") return { kind: "none", why: "The board can't use Claude's claude.ai sign-in. Add the service for automations with its own sign-in or a key (+ Add a key or address)." };
  if (s.scope !== "user" && s.scope !== "local") return { kind: "none", why: "Only servers from your own Claude Code settings can be used by automations." };
  if (pass) return { kind: "connect", pass, how: pass.kind === "local" ? "local" : "mcp" };
  return { kind: "connect", pass: null, how: s.transport === "stdio" ? "local" : "mcp" };
}

/** A proposed connection resolved against the board's passes: the pass it is, or what the card must still do. */
export function resolveProposedPass(p: AutomationProposal["passes"][number], all: Pass[], board?: string): { pass: Pass | null; need: "connect" | "key" | "missing" | "external" | null } {
  const name = p.name.toLowerCase();
  // A key saved for this board serves its automations; another board's keys never do.
  const passes = board === undefined ? all : all.filter((x) => !x.board || x.board === board);
  const pass = passes.find((x) => (p.from && x.claudeName === p.from) || (p.envName && x.envName === p.envName) || (p.url && x.url === p.url))
    ?? passes.find((x) => x.name.toLowerCase() === name || x.claudeName?.toLowerCase() === name) ?? null;
  if (pass?.status === "connected") return { pass, need: null };
  if (p.from && /^claude\.ai\s/i.test(p.from)) return { pass: null, need: "external" };
  if (pass) return { pass, need: pass.kind === "key" ? "key" : "connect" };
  if (p.from || p.url) return { pass: null, need: "connect" };
  if (p.envName) return { pass: null, need: "key" };
  return { pass: null, need: "missing" };
}
