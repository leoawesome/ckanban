// Plain words for the Connections list and a connection's page (tested in connectionText.test.ts). No React, no DOM.
import type { AiId, ClaudeOwn, Connection, ConnectionsState } from "../../lib/api/types/connections";

export const AI_IDS: AiId[] = ["claude", "codex", "gemini", "grok"];
export const AI_NAMES: Record<AiId, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", grok: "Grok" };

/** The status badge: [label, tone] (tones are the .badge classes). */
export function connectionBadge(c: Connection): [string, string] {
  if (c.status === "connected") return [c.kind === "local" ? "Ready" : "Connected", "ok"];
  if (c.status === "needs_reconnect" || c.movedFrom) return ["Sign in again", "blocked"];
  return [c.kind === "key" ? "Key missing" : "Not signed in", "blocked"];
}

/** Whether the row's main button is a sign-in (and its words). Null: nothing to sign in to. */
export function signInLabel(c: Connection): string | null {
  if (c.kind !== "mcp") return null;
  if (c.status === "connected") return c.readOnly ? "Sign in again" : null;
  return c.status === "needs_reconnect" || c.movedFrom ? "Sign in again" : "Sign in";
}

/** "All boards", "Rocketbots only", "Rocketbots and Bookshelf", "3 boards". */
export function boardsText(c: Pick<Connection, "boards" | "boardNames">): string {
  if (c.boards === "all") return "All boards";
  const names = c.boardNames.length ? c.boardNames : c.boards;
  if (names.length === 0) return "No boards";
  if (names.length === 1) return `${names[0]} board only`;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length} boards`;
}

/** The grey line under the name: boards, when it was signed in, who uses it. */
export function connectionSub(c: Connection, ago: (iso: string) => string): string {
  const parts = [boardsText(c)];
  if (c.kind === "key") parts.push("key saved");
  else if (c.kind === "local") parts.push(`program on this computer`);
  else if (c.status === "connected" && c.signedInAt) parts.push(`signed in ${ago(c.signedInAt)}`);
  if (c.usedBy > 0) parts.push(`used by ${c.usedBy} automation${c.usedBy === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** The grey line at the top of a connection's page: how the board reaches it and when it was signed in. */
export function pageStatus(c: Connection, ago: (iso: string) => string): string {
  if (c.kind === "key") return "Uses a key you pasted";
  if (c.kind === "local") return "A program on this computer";
  if (c.status !== "connected") return "The board keeps the sign-in once you sign in";
  // One moved from an old automation sign-in has no sign-in time, but it is signed in.
  return c.signedInAt ? `Signed in ${ago(c.signedInAt)}` : "Signed in";
}

/** The hint shown under a row and at the top of its page: why to sign in again, or that AIs can only read. */
export function connectionHint(c: Connection): string | null {
  if (c.status !== "connected") return c.error;
  if (c.readOnly) return "Read only: AIs can only read until you sign in again.";
  return c.error;
}

/** What a Claude-only row says next to its name: shared already, can't be shared, or nothing. */
export function claudeOwnLine(own: ClaudeOwn | undefined, connections: Connection[]): { kind: "shared"; text: string } | { kind: "why"; text: string } | null {
  if (!own) return null;
  if (own.sharedAs) {
    const c = connections.find((x) => x.id === own.sharedAs);
    const above = `Also in your connections above${c ? ` as ${c.name}` : ""}`;
    // Claude runs use the board's copy only when it stands in for this row (the server sets replacesClaude
    // only for one that is connected and on for Claude); otherwise they keep this one.
    if (!c || c.replacesClaude === own.name) return { kind: "shared", text: `${above}, so Claude runs use that one.` };
    const why = !c.ais.claude ? "It's off for Claude there" : "It isn't signed in yet";
    // Claude runs keep this one only while it is signed in on claude.ai.
    if (own.status !== "connected") return { kind: "shared", text: `${above}. ${why}.` };
    return { kind: "shared", text: `${above}. ${why}, so Claude runs keep this one.` };
  }
  if (!own.shareable && own.why) return { kind: "why", text: `Can't share with other AIs yet: ${own.why}` };
  return null;
}

/** Why an AI's switch is greyed (not installed), or null when it can be turned on. */
export function aiOffReason(state: Pick<ConnectionsState, "ais"> | null, id: AiId): string | null {
  const ai = state?.ais.find((a) => a.id === id);
  if (!ai || ai.installed) return null;
  return `${ai.name || AI_NAMES[id]} isn't installed on this computer`;
}

/** The plain warning on a connection's page, naming the AIs turned on. `shown`: the AIs the user didn't remove. */
export function changeWarning(name: string, ais: Record<AiId, boolean>, readOnly: boolean, shown: AiId[] = AI_IDS): string {
  const on = shown.filter((id) => ais[id]).map((id) => AI_NAMES[id]);
  if (!on.length) return `No AI can use ${name} now.`;
  const who = on.length > 1 && on.length === shown.length ? "Any AI turned on here" : listJoin(on);
  return readOnly
    ? `${who} can only read your ${name} data for now. Sign in again to let them change things too.`
    : `${who} can read and change your ${name} data in their runs.`;
}

/** The confirm text for Remove, naming the automations that use it. */
export function removeText(c: Connection): string {
  const base = `The board forgets its sign-in for ${c.name}. No AI or automation can use it after this.`;
  if (c.usedByNames.length) return `${base} ${c.usedByNames.length === 1 ? "The automation" : "The automations"} ${listJoin(c.usedByNames)} will wait until you add it again.`;
  if (c.usedBy) return `${base} ${c.usedBy} automation${c.usedBy === 1 ? "" : "s"} using it will wait until you add it again.`;
  return base;
}

/** The row's chips in words: "On for Claude and Codex, and automations. Off for Gemini and Grok." */
export function whoText(c: Pick<Connection, "ais" | "automations">, shown: AiId[] = AI_IDS): string {
  const on = shown.filter((id) => c.ais[id]).map((id) => AI_NAMES[id]);
  const off = shown.filter((id) => !c.ais[id]).map((id) => AI_NAMES[id]);
  if (c.automations) on.push("automations");
  else off.push("automations");
  return [on.length ? `On for ${listJoin(on)}.` : "", off.length ? `Off for ${listJoin(off)}.` : ""].filter(Boolean).join(" ");
}

/** "a", "a and b", "a, b and c". */
export function listJoin(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** A Claude server name without the "claude.ai " prefix, for matching ClaudeOwn rows to the live list. */
export function ownFor(claude: ClaudeOwn[] | undefined, name: string): ClaudeOwn | undefined {
  return claude?.find((o) => o.name === name);
}
