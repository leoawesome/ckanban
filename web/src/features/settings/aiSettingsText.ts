// Words for the AI section of Board settings: each AI's sign-in state and plan usage, from its GET /api/providers entry.
// Plain helpers, no React, so tests can import them.
import type { ProviderInfo } from "../../lib/api/types/providers";
import { clockTime } from "../usage/limitText";
import { signInStep } from "../../lib/aiModels";
import { isProviderId } from "../../lib/models";

/** The badge beside an AI's name. `ok`: ready to run tickets; `warn`: needs the user; `off`: not on this computer. */
export interface AiState {
  tone: "ok" | "warn" | "off";
  label: string;
  /** What to do about it, when the user must act. */
  hint: string | null;
}

/** One plan window as the section draws it. */
export interface AiWindow {
  label: string;
  percent: number;
  resetsAt: string | null;
  warn: boolean;
}

/** Codex's `usage` (server `codex/usage.rs`). */
interface CodexUsage {
  kind: "plan" | "apiKey";
  plan?: string | null;
  windows?: { id: string; label: string; usedPercent: number; resetsAt: string | null; warn?: boolean; full?: boolean }[];
  warnAt?: number;
}

/** Claude's `usage` (the kept GET /api/usage answer). */
interface ClaudeUsage {
  windows?: { key: string; label: string; percent: number; resetsAt: string | null }[];
}

/** Usage at or above this percent shows as a warning (the server's `warnAt`). */
export const WARN_AT = 80;

/** Whether Claude's usage holds numbers (then it is signed in: the numbers come from its account). */
const claudeWindows = (info: ProviderInfo): AiWindow[] => {
  const u = info.usage as ClaudeUsage | null;
  if (!u || !Array.isArray(u.windows)) return [];
  // The 5 hour and weekly windows; the per-model weekly ones stay in the header's usage box.
  return u.windows
    .filter((w) => w.key === "five_hour" || w.key === "seven_day")
    .map((w) => ({ label: w.key === "five_hour" ? "5 hour" : "weekly", percent: w.percent, resetsAt: w.resetsAt, warn: w.percent >= WARN_AT }));
};

/** Plan windows to show, the 5 hour one first; empty when the AI hasn't said. */
export function aiWindows(info: ProviderInfo | null, now = Date.now()): AiWindow[] {
  // Signed out or gone: numbers kept from before would mislead.
  if (!info?.installed || info.signedIn === false) return [];
  if (info.id === "claude") return claudeWindows(info);
  const u = info.usage as CodexUsage | null;
  if (!u || u.kind !== "plan" || !Array.isArray(u.windows)) return [];
  const warnAt = u.warnAt ?? WARN_AT;
  return u.windows.map((w) => {
    // A window whose reset has passed starts again from 0 (the server says so too; this covers a kept answer).
    const reset = !!w.resetsAt && Date.parse(w.resetsAt) <= now;
    const percent = reset ? 0 : Math.round(w.usedPercent);
    return { label: w.label, percent, resetsAt: reset ? null : w.resetsAt, warn: percent >= warnAt };
  });
}

/** ChatGPT's plans in the words its own site uses. The maker's ids are longer ("self_serve_business_prolite"), so the
 *  first word found in one names it; the wider words come first. */
const CHATGPT: [RegExp, string][] = [
  [/enterprise/, "Enterprise"], [/business|team/, "Business"], [/edu|k12/, "Edu"], [/pro/, "Pro"], [/plus/, "Plus"], [/go\b/, "Go"], [/free/, "Free"],
];

/** "ChatGPT Plus" for Codex's "plus", "Max plan" for Claude's "max"; null when unknown. */
export function planName(info: ProviderInfo | null): string | null {
  const raw = (info?.id === "codex" ? (info.usage as CodexUsage | null)?.plan : null) ?? info?.plan;
  if (!raw) return null;
  const id = raw.toLowerCase().replace(/[_-]+/g, " ");
  if (info?.id === "codex") {
    const known = CHATGPT.find(([is]) => is.test(id));
    return known ? `ChatGPT ${known[1]}` : "ChatGPT plan";
  }
  return `${id.replace(/\b[a-z]/g, (c) => c.toUpperCase())} plan`;
}

/** Sign-in state and what to do. `mac`: say "Terminal"; elsewhere "a terminal". `noList`: why there is no list to find the
 *  AI in (`noListYet`); without it, an AI without an entry isn't installed. */
export function aiState(info: ProviderInfo | null, name: string, mac: boolean, noList: "checking" | "failed" | null = null): AiState {
  if (!info && noList) return noList === "checking" ? { tone: "off", label: "Checking…", hint: null } : { tone: "warn", label: "Couldn't check", hint: "Tap Check again." };
  // The AI by its entry's id, else by its name ("Codex" → codex); each says how to sign in (signInStep).
  const id = info?.id ?? name.toLowerCase();
  const step = isProviderId(id) ? signInStep(id, mac) : { text: mac ? "Open Terminal" : "Open a terminal", command: `${id} login` };
  if (!info || !info.installed) {
    return { tone: "off", label: "Not installed", hint: `Install ${name} on this ${mac ? "Mac" : "computer"}, then tap Check again.` };
  }
  if (info.signedIn === false) {
    return { tone: "warn", label: "Not signed in", hint: `${step.text}${step.command ? `, run ${step.command}` : ""}, then tap Check again.` };
  }
  // Not known yet for Claude (signedIn null: not checked, or its check failed): its usage numbers come from its account, so they mean signed in.
  if (info.signedIn === null && !claudeWindows(info).length) return { tone: "ok", label: "Installed", hint: null };
  return { tone: "ok", label: "Signed in", hint: null };
}

/** The line under the name: "ChatGPT Plus · 42% of the 5 hour limit, resets 18:30". */
export function usageLine(info: ProviderInfo | null, now = Date.now()): string | null {
  if (!info?.installed || info.signedIn === false) return null;
  const plan = planName(info);
  if (info.id === "codex" && (info.usage as CodexUsage | null)?.kind === "apiKey") {
    return "Signed in with an API key: there is no plan limit to show.";
  }
  const [main] = aiWindows(info, now);
  if (!main) {
    const wait = info.id === "codex" ? "Plan usage shows after its first run or within a few minutes." : null;
    return [plan, wait].filter(Boolean).join(" · ") || null;
  }
  const reset = main.resetsAt ? `, resets ${clockTime(main.resetsAt, now)}` : "";
  return [plan, `${main.percent}% of the ${main.label} limit${reset}`].filter(Boolean).join(" · ");
}

/** The warning when any window is at or above WARN_AT ("Almost at the weekly limit"), else null. `wait`: for Claude, what
 *  waits and until when (`claudeWait`; null: nothing does; left out: not known). */
export function usageWarning(info: ProviderInfo | null, now = Date.now(), wait?: string | null): string | null {
  const w = aiWindows(info, now).filter((x) => x.warn).sort((a, b) => b.percent - a.percent)[0];
  const full = !!w && w.percent >= 100;
  if (wait) return full && wait.startsWith("Claude tickets") ? `The ${w.label} limit is used up. ${wait}` : wait;
  if (!w) return null;
  if (full) return `The ${w.label} limit is used up${wait === null ? "." : ": its tickets wait until it resets."}`;
  return `Almost at the ${w.label} limit (${w.percent}%).`;
}
