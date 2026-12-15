// Words and grouping for the teammate gallery (TeamGallery.tsx). Plain helpers, no React, so tests can import them.
import { AI_NAMES, type ProviderId } from "../../lib/models";

/** The gallery's group headings, in order, and the entries under each. An entry in none goes under "More". */
const GROUPS: [string, string[]][] = [
  ["Review", ["reviewer", "qa", "qa-lead", "blast-radius", "security", "breaker"]],
  ["Build and design", ["engineer", "designer", "ux-critic"]],
  ["Plan", ["researcher", "visionary", "journey", "facilitator"]],
];

/** A gallery entry's name in words: "QA tester", "Blast radius"; an unknown one from its handle ("a11y-tester" -> "A11y tester"). */
const TITLES: Record<string, string> = {
  reviewer: "Reviewer", qa: "QA tester", "qa-lead": "QA lead", "blast-radius": "Blast radius", security: "Security", breaker: "Breaker",
  engineer: "Engineer", designer: "Designer", "ux-critic": "UX critic", researcher: "Researcher", visionary: "Visionary",
  journey: "Journey walker", facilitator: "Facilitator",
};

export function entryTitle(name: string): string {
  if (TITLES[name]) return TITLES[name];
  const words = name.split("-");
  return [words[0].charAt(0).toUpperCase() + words[0].slice(1), ...words.slice(1)].join(" ");
}

/** Entries under their headings, in the gallery's order; empty groups left out. */
export function groupEntries<E extends { name: string }>(entries: E[]): { title: string; entries: E[] }[] {
  const known = new Set(GROUPS.flatMap(([, n]) => n));
  const out = GROUPS.map(([title, names]) => ({ title, entries: names.map((n) => entries.find((e) => e.name === n)).filter((e): e is E => !!e) }));
  out.push({ title: "More", entries: entries.filter((e) => !known.has(e.name)) });
  return out.filter((g) => g.entries.length > 0);
}

/** Names a new teammate can't take besides the user's teammates (the server's list in `add_from_gallery`). */
const RESERVED = ["main", "you", "all", "system", "current"];

/** `base`, or `base-2`, `base-3`...: the first name not taken (the server's `free_name`, cut to 24 characters). */
export function freeName(base: string, taken: string[]): string {
  const all = new Set([...taken, ...RESERVED]);
  if (!all.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const name = `${base.slice(0, 24 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!all.has(name)) return name;
  }
}

/** "Claude Opus 5.5" or "Codex": the AI and, when it names one, its model. */
export const aiAndModel = (provider: ProviderId, modelLabel: string | null): string => [AI_NAMES[provider], modelLabel].filter(Boolean).join(" ");

/** The toast after an add: "Added @security on Codex GPT-6.1 Sol to this board". */
export const addedText = (name: string, on: string, where: string): string => `Added @${name} on ${on} to ${where}`;

/** A row's line when the entry's AI can't run: "uses Codex in huddles"; null when it can or nothing stands in. */
export function standInLine(canRun: boolean, standIn: ProviderId | null): string | null {
  if (canRun) return null;
  return standIn ? `uses ${AI_NAMES[standIn]} in huddles` : "no AI here can run it yet";
}

/** Who added a teammate by itself, for its row: "Added by a review", "Added by a squad". */
export const addedByText = (by: "review" | "squad" | null | undefined): string | null =>
  by === "review" ? "Added by a review" : by === "squad" ? "Added by a squad" : null;

/** A teammate added by itself in the last week shows "New" in Team. */
export const isNew = (p: { addedBy?: string | null; addedAt?: string | null }, now = Date.now()): boolean =>
  !!p.addedBy && !!p.addedAt && now - new Date(p.addedAt).getTime() < 7 * 24 * 3600_000;
