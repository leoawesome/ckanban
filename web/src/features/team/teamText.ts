// Plain helpers for the Team tab (teammates and squads), kept apart from the components so tests can import them.
import { timeAgo } from "../../lib/time";

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "5h ago · 9 huddles", or "never used". */
export function usageText(u: { huddles: number; lastUsed: string | null } | undefined): string {
  return u?.huddles ? `${u.lastUsed ? timeAgo(u.lastUsed) : "used"} · ${plural(u.huddles, "huddle")}` : "never used";
}

/** A scope chip, only for the exceptions (all boards is the default). */
export function scopeChip(x: { source: string; base: string | null; builtin: boolean }): { text: string; tone: string } | null {
  if (x.source === "board") return x.base ? { text: "changed on this board", tone: "warn" } : { text: "this board only", tone: "" };
  if (x.source === "global" && x.builtin) return { text: "changed", tone: "" };
  return null;
}

/** Where Reset goes back to. */
export const resetTitle = (x: { base: string | null }) => `Back to the ${x.base === "builtin" ? "built-in" : "all-boards"} version`;

/** Whether Codex gets a row in the Teammates list: installed on this Mac, or the user already saved a look or a name for it
 * (the avatar editor lists it on the same rule). */
export const codexListed = (installed: boolean, saved: Record<string, unknown>): boolean =>
  installed || Object.prototype.hasOwnProperty.call(saved, "codex");

/** Whether a bot's row (Claude, Codex) matches the list's filter `q` (already trimmed and lower case). */
export const botMatches = (q: string, id: string, name: string, role: string): boolean =>
  !q || id.includes(q) || name.toLowerCase().includes(q) || role.toLowerCase().includes(q);

/** The heading over the bot rows: "AI" over both, else the one bot's own name. */
export const botGroupTitle = (claude: boolean, codex: boolean): string => (claude && codex ? "AI" : codex ? "Codex" : "Claude");

/** The longest prompt the server saves (MAX_PROMPT in rust/board/crates/prompts/src/team/presets.rs, UTF-16 units). */
export const MAX_PROMPT = 8000;

/** A typed name as the server saves it (`preset_name` in presets.rs): small letters, digits and dashes, at most 24. */
export const savedNameOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);

/** Why the teammate editor can't save yet, or null. `from`: its name when it opened (a rename keeps its own name
 *  free); `taken`: the names the user's teammates (and @main) have; `problem`: the AI's refusal of the Runs on choice. */
export function editorBlocker(d: { name: string; prompt: string }, o: { isNew: boolean; from: string; taken: string[]; problem: string | null }): string | null {
  const name = savedNameOf(d.name);
  if (!name) return "Add a name to save.";
  if (!d.prompt.trim()) return "Say who it is and what it does to save.";
  if ((o.isNew || name !== o.from) && o.taken.includes(name)) return `You already have @${name}. Pick another name.`;
  if (d.prompt.length > MAX_PROMPT) return `Keep "Who it is and what it does" under ${MAX_PROMPT.toLocaleString("en-US")} characters (now ${d.prompt.length.toLocaleString("en-US")}).`;
  return o.problem;
}
