// Words and small rules for a teammate joining: at setup (FirstTeammate) and later (AddTeammate). Pure: no React, no DOM.
import { AVATAR_ANIMALS, AVATAR_TILES, type AvatarAnimal, type AvatarLook } from "../avatar/avatarLook";
import { AI_NAMES, isProviderId, type ProviderId } from "../../lib/models";
import roles from "../../../../rust/board/crates/prompts/src/team/role-faces.json";
import { RESERVED } from "../team/galleryText";

/** The longest name a nameplate takes (the server's MAX_LABEL in team/first.rs, and the longest handle). */
export const MAX_NAME = 24;

/** The software a teammate runs on, as its maker calls it. */
export const SOFTWARE: Record<ProviderId, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini", grok: "Grok" };

/** What an animal says when its face is picked. */
export const HELLO: Record<AvatarAnimal, string> = {
  penguin: "I was already dressed for work.", lion: "I'll keep the roaring down.", tiger: "I've earned my stripes.",
  fox: "Nothing gets past me.", panda: "These aren't dark circles. I slept fine.", owl: "Late nights are fine with me.",
  cat: "I'll only sit on your keyboard once.", bear: "No winter break this year.", rabbit: "I'm all ears.",
  monkey: "I’ll swing into action.", cockatoo: "Who shall we talk to first?",
  beaver: "Let’s build something.", elephant: "I’ll keep that in mind.",
  koala: "Once I hold on, I don't let go.", frog: "I'll hop right to it.", dog: "Is it a ticket? Is it for me?",
};
/** What it says when patted, besides its animal's line. */
const PATS = ["That tickles.", "Hello again!", "Ready when you are."];

/** The first teammate's hello. */
export const firstHello = (name: string) => `Hi, I'm ${name}! Hand me your first ticket and I'll look after it.`;

const pick = <T,>(list: readonly T[], not: T | undefined, random: () => number): T => {
  const left = list.filter((x) => x !== not);
  return left[Math.floor(random() * left.length)] ?? list[0];
};
/** The line after a pat: never the one shown now. */
export const patLine = (animal: AvatarAnimal, shown: string, random = Math.random): string => pick([...PATS, HELLO[animal]], shown, random);
/** What the first teammate does, for setup. On Claude or Codex, Welcome also gives it the board's jobs that read text
 *  from outside (the server's `make_first`); on Gemini or Grok it doesn't, so these aren't promised. */
export const firstJobs = (ai: ProviderId | null): string[] =>
  ["Starts at every new ticket", ...(ai === "claude" || ai === "codex" ? ["Tells you when something needs you", "Writes ticket titles and notes"] : [])];

/** "Surprise me": another animal, on any tile. */
export const surpriseLook = (now: AvatarLook, random = Math.random): AvatarLook => ({ animal: pick(AVATAR_ANIMALS, now.animal, random), tile: pick(AVATAR_TILES, undefined, random) });

/** The @handle a name makes (the server's `preset_name`): small letters and digits, dashes between; "" when it has none. */
export const handleOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_NAME);

/** Why the name can't be used, as the nameplate says it; null when it can. `own`: the AI it may be named after.
 *  `taken`: the handles in use. */
export function nameProblem(handle: string, taken: readonly string[], own?: ProviderId): string | null {
  if (taken.includes(handle)) return `There is already a @${handle}`;
  if (RESERVED.includes(handle)) return `@${handle} is kept for the board`;
  if (isProviderId(handle) && handle !== own) return `@${handle} is kept for ${AI_NAMES[handle]}`;
  return null;
}

/** What a teammate made from each gallery entry says. */
const ROLE_LINES: Record<string, (name: string) => string> = {
  reviewer: (n) => `I'm ${n}. I read every line so you don't have to.`,
  qa: (n) => `I'm ${n}. I click everything twice.`,
  "qa-lead": (n) => `I'm ${n}. I split up the testing and send you one list.`,
  "blast-radius": (n) => `I'm ${n}. I find what else a change can touch.`,
  security: (n) => `I'm ${n}. I check every lock before we leave.`,
  breaker: (n) => `I'm ${n}. If it can break, I'll break it first.`,
  engineer: (n) => `I'm ${n}. Hand me a part and I'll build it.`,
  designer: (n) => `I'm ${n}. Let's make it look like you meant it.`,
  "ux-critic": (n) => `I'm ${n}. I count every tap.`,
  researcher: (n) => `I'm ${n}. Give me a question, I'll bring the sources.`,
  visionary: (n) => `I'm ${n}. I have an idea nobody asked for.`,
  journey: (n) => `I'm ${n}. I walk the whole way, like a new user.`,
  facilitator: (n) => `I'm ${n}. I keep the talk short and moving.`,
};
export const roleHello = (entry: string | null, name: string): string =>
  (entry ? ROLE_LINES[entry] ?? ((n: string) => `I'm ${n}. Call me over any time.`) : (n: string) => `I'm ${n}. Tell me what you need and I'll learn it.`)(name);

/** Someone new's face and name before the user picks: a frog called Lily. */
export const NEW_LOOK: AvatarLook = { animal: "frog", tile: "navy" };

/** The gallery computes each available face with the same chooser used on save. */
export function roleLook(text: string, faces?: Record<string, AvatarLook>): AvatarLook {
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    const match = roles.find(r => r.words.includes(word));
    if (match) return faces?.[match.animal] ?? { animal: match.animal, tile: match.tile } as AvatarLook;
  }
  return faces?.unknown ?? NEW_LOOK;
}
export const NEW_NAME = "Lily";

/** The entries "Good at" shows before "Show all": the ones most teams add first, the rest filling up. */
const FIRST_ROLES = ["qa", "designer", "researcher", "reviewer", "engineer"];
export function shortList<E extends { name: string; have: unknown }>(entries: E[], n = FIRST_ROLES.length): E[] {
  const at = (e: E) => { const i = FIRST_ROLES.indexOf(e.name); return i < 0 ? FIRST_ROLES.length : i; };
  return entries.filter((e) => !e.have).map((e, i) => ({ e, i })).sort((a, b) => at(a.e) - at(b.e) || a.i - b.i).slice(0, n).map((x) => x.e);
}

/** The AI a new teammate starts on, and the rest of the sentence "Runs on Codex…". Another signed-in AI than the
 *  default teammate's comes first: then one can work while the other rests. */
export function startsOn(ais: { id: ProviderId; ready: boolean; canRun: boolean }[], first: { name: string; ai: ProviderId } | null, fallback: ProviderId): { ai: ProviderId; why: string } {
  const other = first && (ais.find((a) => a.canRun && a.id !== first.ai) ?? ais.find((a) => a.ready && a.id !== first.ai));
  if (first && other) return { ai: other.id, why: `, so they can carry on when @${first.name} rests` };
  const ready = ais.filter((a) => a.ready);
  const ai = ready.some((a) => a.id === fallback) ? fallback : ready[0]?.id ?? fallback;
  return { ai, why: ready.length === 1 ? `, the only AI signed in here` : "" };
}

/** A new teammate's instructions when the user wrote only one line about it. */
export const promptFrom = (name: string, does: string): string => `You are ${name}, a teammate on this board. What you do: ${does.trim().replace(/[.\s]+$/, "")}. Say in plain words what you did.`;

/** The ideas for a first ticket. The first one carries the careful instructions of a report the reader can check. */
export const FIRST_IDEAS: { title: string; body: string }[] = [
  {
    title: "Look around this folder and tell me what's in it",
    body: [
      "Read this folder and write a short report on what is in it and how it is put together. Do not change, add or delete any files in the folder.",
      "",
      "First look at what kind of folder this is: documents, code, or a mix. Write the report for that kind of folder, in plain words for someone who may not be technical.",
      "",
      "Save it as `report.md` in this ticket's outputs folder, covering:",
      "- What the folder is for, in two or three sentences",
      "- The main folders and files and what each is for",
      "- Only if it is a code project: how to install, run and test it",
      "- Where a newcomer should start reading",
      "",
      "Mark every statement: put \"(checked: <file name>)\" after something you saw in a file you read, and \"(guess)\" after something you worked out without reading it. Don't hide guesses.",
      "",
      "End the report with a section called \"How to check this report\":",
      "- 2 or 3 checks the reader can do themselves in a couple of minutes, chosen for this folder. Name the exact file or folder to open and what they should see there. For a code project, one check can be running the start command you gave and what should appear. For a folder of documents, don't suggest running anything.",
      "- One line on what a wrong answer would look like, such as a file that doesn't exist or a description that doesn't match what is inside.",
      "- One last line: checking a few concrete claims like this is how to judge any work a teammate hands back, and the parts marked \"(guess)\" are where to look first.",
    ].join("\n"),
  },
  { title: "Find one small thing to fix, and fix it", body: "" },
  { title: "Write down how this project works", body: "" },
];
export const ideaBody = (title: string): string => FIRST_IDEAS.find((i) => i.title === title)?.body ?? "";
