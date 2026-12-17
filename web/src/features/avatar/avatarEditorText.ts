// Words and small helpers for the avatar editor (AvatarEditor.tsx): who is in its list and under what name, the
// "Fox · Navy" line, and what a pick changes.
import { ANIMALS, tileLabel } from "./animals";
import { avatarKey, BOT_NAMES, type AvatarAnimal, type AvatarLook } from "./avatarLook";

/** Someone whose avatar can be changed: "claude", "you" or a teammate's name, and the name to show. */
export interface AvatarPerson {
  who: string;
  label: string;
}

/** The built-in teammates with their own look, as named on the Team page; the list until the board's teammates load. */
export const BUILTIN_TEAMMATES: AvatarPerson[] = [
  { who: "main", label: "Whoever sits at the ticket" }, { who: "reviewer", label: "Code reviewer" }, { who: "qa", label: "QA tester" },
  { who: "qa-lead", label: "QA lead" }, { who: "engineer", label: "Engineer" }, { who: "designer", label: "Designer" },
  { who: "security", label: "Security reviewer" }, { who: "blast-radius", label: "What could this break" },
  { who: "breaker", label: "Tries to break it" }, { who: "researcher", label: "Researcher" }, { who: "ux-critic", label: "Solo-dev UX critic" },
  { who: "facilitator", label: "Facilitator" },
];

/** The editor's list: Claude, the other AIs the caller shows (`bots`: Codex, Gemini, Grok when on this Mac), You, then
 * every teammate (the board's own list when loaded, else the built-ins), then anyone else the caller passed. Each once,
 * by the name its choice is saved under. */
export function editorPeople(claudeLabel: string, teammates: { name: string; role?: string }[] | null, extra: AvatarPerson[] = [], bots: AvatarPerson[] = []): AvatarPerson[] {
  const out: AvatarPerson[] = [{ who: "claude", label: claudeLabel }, ...bots.filter((b) => b.who !== "claude"), { who: "you", label: "You" }];
  // Every AI's id is kept out of the teammate list even when it isn't shown: it is the AI's name.
  const seen = new Set<string>([...Object.keys(BOT_NAMES), "you"]);
  const add = (p: AvatarPerson) => {
    const k = avatarKey(p.who);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push({ who: k, label: p.label || k });
  };
  for (const t of teammates ?? BUILTIN_TEAMMATES.map((b) => ({ name: b.who, role: b.label }))) add({ who: t.name, label: t.role || t.name });
  for (const p of extra) add(p);
  return out;
}

/** "Fox · Navy": the look in words, under a bot's name in the list. */
export const lookLine = (l: AvatarLook): string => `${ANIMALS[l.animal].name} · ${tileLabel(l.tile)}`;

export const sameLook = (a: AvatarLook, b: AvatarLook): boolean => a.animal === b.animal && a.tile === b.tile;

/** Picking an animal also picks its own tile (each animal has the tile it looks best on). */
export const pickAnimal = (animal: AvatarAnimal): AvatarLook => ({ animal, tile: ANIMALS[animal].tile });
