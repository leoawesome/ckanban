import type { AiTool } from "../../lib/api/types/aiTools";

/** The one line the board shows about its AI tools, or null for none. */
export type AiUpdateView =
  | { kind: "new"; tools: AiTool[] }
  | { kind: "busy"; tools: AiTool[] }
  | { kind: "failed"; tool: AiTool }
  | { kind: "done"; tools: AiTool[] };

/** A finished update is news for a day, also on the user's other devices. */
const DONE_FOR_MS = 24 * 3600_000;

/** What hiding remembers: a new version until the next one, a result until the next update. */
export const hideKey = (t: AiTool): string =>
  t.update?.finishedAt && !busy(t) ? `${t.id}:${t.update.finishedAt}` : `${t.id}:${t.latest}`;
const newKey = (t: AiTool) => `${t.id}:${t.latest}`;

const busy = (t: AiTool) => t.update?.state === "updating" || t.update?.state === "waiting";

/** One line at a time: an update under way, then a failure, then a result, then what is out. */
export function aiUpdateView(tools: AiTool[] | null, hidden: ReadonlySet<string>, now = Date.now()): AiUpdateView | null {
  if (!tools) return null;
  const running = tools.filter(busy);
  if (running.length) return { kind: "busy", tools: running };
  const failed = tools.find((t) => t.update?.state === "failed" && !hidden.has(hideKey(t)));
  if (failed) return { kind: "failed", tool: failed };
  const done = tools.filter((t) => t.update?.state === "done" && !hidden.has(hideKey(t)) && now - Date.parse(t.update.finishedAt ?? "") < DONE_FOR_MS);
  if (done.length) return { kind: "done", tools: done };
  const out = tools.filter((t) => t.updateAvailable && !hidden.has(newKey(t)));
  return out.length ? { kind: "new", tools: out } : null;
}

/** The keys that hide the line `v` shows. */
export const keysOf = (v: AiUpdateView): string[] =>
  v.kind === "new" ? v.tools.map(newKey) : v.kind === "failed" ? [hideKey(v.tool), newKey(v.tool)] : v.kind === "done" ? v.tools.map(hideKey) : [];

/** "Grok", "Grok and Gemini", "Claude, Grok and Gemini". */
export const andList = (names: string[]): string => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";

const waits = (t: AiTool) => `${t.update!.waiting === 1 ? "a running job that uses" : `${t.update!.waiting} running jobs that use`} ${t.name}`;

export function busyText(tools: AiTool[]): string {
  const waiting = tools.filter((t) => t.update?.state === "waiting");
  const going = tools.filter((t) => t.update?.state === "updating").map((t) => t.name);
  return [
    going.length ? `Updating ${andList(going)}… Your tickets keep running.` : "",
    ...waiting.map((t) => `${t.name}'s update waits for ${waits(t)} to finish.`),
  ].filter(Boolean).join(" ");
}

/** "New model: Grok 4.8." after an update, "" when none came with it. */
export function newModelsText(tools: AiTool[]): string {
  const models = tools.flatMap((t) => t.update?.newModels ?? []);
  return models.length ? `New model${models.length > 1 ? "s" : ""}: ${models.join(", ")}.` : "";
}

/** A card's version line in Settings and what stands beside it. */
export interface VersionLine {
  text: string;
  action: "update" | "retry" | "updating" | "waiting" | "open" | null;
  /** Why the last update failed. */
  error?: string;
}

export function versionLine(t: AiTool | null | undefined): VersionLine | null {
  if (!t?.installed) return null;
  const u = t.update;
  if (u?.state === "updating") return { text: `Updating to ${u.to}…`, action: "updating" };
  if (u?.state === "waiting") return { text: `${u.to} waits for ${waits(t)} to finish.`, action: "waiting" };
  const version = t.version ? `Version ${t.version}` : "Version unknown";
  if (t.app) return { text: `${version}, updates with the ${t.app} app`, action: "open" };
  const text = t.updateAvailable ? `${version}, ${t.latest} is ready` : version;
  if (u?.state === "failed" && (t.updateAvailable || !t.version)) return { text, action: t.updateAvailable ? "retry" : null, error: u.error ?? "The update didn't install." };
  if (t.updateAvailable) return { text, action: "update" };
  return { text: t.version && t.latest ? `${version}, up to date` : version, action: null };
}
