// Avatar looks (AvatarFace.tsx draws them): an animal on a coloured tile. The lists, the default look for Claude, the
// user and every teammate, and the lookup that puts a saved choice over the default. Saved choices come from the daemon
// (GET /api/avatars, <home>/avatars.json); the server keeps the same lists and the same clean rule.
import { faceLookKey, handleBase } from "../huddle/huddleText";

/** The animals, in the editor's order. The server has the same list. */
export const AVATAR_ANIMALS = ["penguin", "lion", "tiger", "fox", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog"] as const;
/** The tile colours behind the animal, in the editor's order. The server has the same list. */
export const AVATAR_TILES = ["black", "white", "cream", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"] as const;
export const AVATAR_MOODS = ["idle", "thinking", "working", "waiting", "done", "failed"] as const;

export type AvatarAnimal = (typeof AVATAR_ANIMALS)[number];
export type AvatarTile = (typeof AVATAR_TILES)[number];
export type AvatarMood = (typeof AVATAR_MOODS)[number];
/** What a face can show: a mood, or paused (a teammate waiting for its AI to come back: the idle animal greyed, with a
 * clock badge). Paused has no 3D loop of its own; it plays the idle one. */
export type FaceMood = AvatarMood | "paused";

/** One avatar: which animal, on which tile. */
export interface AvatarLook {
  animal: AvatarAnimal;
  tile: AvatarTile;
}

/** Saved choices by name: "claude", "codex", "you" or a teammate name. A field left out is that bot's default. A named
 * bot's entry (Claude's, Codex's) may also hold `name`, the name the board shows in place of its own (botName). */
export type SavedAvatars = Record<string, Partial<AvatarLook> & { name?: string }>;

/** The name the board shows for Claude when the user gave none. */
export const DEFAULT_CLAUDE_NAME = "Claude";
/** The bots the user may rename, with the name each shows by default. The server has the same list (`NAMED_BOTS`). */
export const BOT_NAMES = { claude: DEFAULT_CLAUDE_NAME, codex: "Codex", gemini: "Gemini", grok: "Grok" } as const;
export type NamedBot = keyof typeof BOT_NAMES;
export const isNamedBot = (k: string): k is NamedBot => Object.prototype.hasOwnProperty.call(BOT_NAMES, k);
/** Longest name kept (characters); the server keeps the same. */
export const MAX_CLAUDE_NAME = 24;

/** A name as kept: one line, spaces collapsed, trimmed, at most MAX_CLAUDE_NAME characters; "" when unusable or "Claude".
 * Same rule as the server's. */
export function cleanClaudeName(v: unknown): string {
  return cleanBotName(v, "claude");
}

/** cleanClaudeName for any named bot: "" for its own default name ("Codex" for Codex). */
export function cleanBotName(v: unknown, bot: NamedBot): string {
  if (typeof v !== "string") return "";
  const one = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\p{Cf}+/gu, "").replace(/\s+/g, " ").trim();
  const name = Array.from(one).slice(0, MAX_CLAUDE_NAME).join("").trim();
  return name.toLowerCase() === BOT_NAMES[bot].toLowerCase() ? "" : name;
}

/** The name the board shows for a named bot: the user's saved name, else its own ("Claude", "Codex"; missing, empty
 * or damaged too). */
export function botName(saved: SavedAvatars | null | undefined, bot: NamedBot): string {
  if (!saved || typeof saved !== "object" || !Object.prototype.hasOwnProperty.call(saved, bot)) return BOT_NAMES[bot];
  const e = saved[bot];
  return (e && typeof e === "object" && cleanBotName(e.name, bot)) || BOT_NAMES[bot];
}

/** The name the board shows for Claude: the user's saved name, else "Claude" (missing, empty or damaged too). */
export const claudeName = (saved?: SavedAvatars | null): string => botName(saved, "claude");

const look = (animal: AvatarAnimal, tile: AvatarTile): AvatarLook => ({ animal, tile });

/** The main Claude: a fox on cream (light enough to read as a circle on light and dark pages). */
export const CLAUDE_LOOK = look("fox", "cream");
/** Codex, the second AI a ticket can run on: an owl on mint. */
export const CODEX_LOOK = look("owl", "mint");
/** Gemini (Google's agy): a rabbit on navy. */
export const GEMINI_LOOK = look("rabbit", "navy");
/** Grok: a cat on coral. */
export const GROK_LOOK = look("cat", "coral");
/** Each AI's bot look, by its id (models.ts PROVIDERS). */
export const AI_LOOKS: Record<NamedBot, AvatarLook> = { claude: CLAUDE_LOOK, codex: CODEX_LOOK, gemini: GEMINI_LOOK, grok: GROK_LOOK };
/** The AIs, in the order the board lists them. */
export const AI_IDS = Object.keys(BOT_NAMES) as NamedBot[];
/** The human user: a penguin on sky. */
export const YOU_LOOK = look("penguin", "sky");

/** Built-in teammates (the keys faceLookKey knows). Teammates that share an animal have different tiles, and none has
 * an AI's or the user's look. */
export const TEAMMATE_LOOKS: Record<string, AvatarLook> = {
  main: look("lion", "navy"),
  facilitator: look("koala", "mint"),
  reviewer: look("panda", "violet"),
  qa: look("cat", "teal"),
  "qa-lead": look("cat", "navy"),
  engineer: look("bear", "sky"),
  designer: look("rabbit", "coral"),
  security: look("tiger", "forest"),
  researcher: look("panda", "forest"),
  "ux-critic": look("frog", "white"),
  "blast-radius": look("dog", "sand"),
  breaker: look("tiger", "black"),
  ponytail: look("rabbit", "violet"),
};

/** Who an avatar is for: "claude", "you", a teammate name or handle ("qa-2"), or a huddle participant. */
export type AvatarWho = string | { handle: string; role?: string | null; preset?: string | null; kind?: string | null };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

/** The known fields of one saved look: a known `animal` and `tile` (exact match). Everything else is dropped, the old
 * cartoon fields (face, hair, colour...) included, so an old entry shows the bot's default. Same rule as the server's. */
export function cleanAvatarLook(v: unknown): Partial<AvatarLook> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const x = v as Record<string, unknown>;
  const out: Partial<AvatarLook> = {};
  if (oneOf(AVATAR_ANIMALS, x.animal)) out.animal = x.animal;
  if (oneOf(AVATAR_TILES, x.tile)) out.tile = x.tile;
  return out;
}

const same = (a: AvatarLook, b: AvatarLook) => a.animal === b.animal && a.tile === b.tile;

/** The tiles hashedLook picks from: the list before cream came, so a teammate's hashed look stayed the same when it did. */
const HASH_TILES: readonly AvatarTile[] = ["black", "white", "sky", "navy", "teal", "forest", "mint", "sand", "coral", "violet"];
/** Looks hashedLook never gives: every AI's (Claude's, Codex's, Gemini's, Grok's), the user's and Claude's old fox on navy (skipped then, so still skipped). */
const HASH_SKIP: AvatarLook[] = [...Object.values(AI_LOOKS), YOU_LOOK, look("fox", "navy")];

/** A stable look for a teammate with no built-in one: FNV-1a of its handle without -N picks the animal and the tile.
 * It never lands on Claude's, Codex's or the user's look (the next tile instead). */
export function hashedLook(handle: string): AvatarLook {
  let h = 0x811c9dc5;
  for (const c of handleBase(handle).replace(/-\d+$/, "")) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  h >>>= 0;
  const animal = AVATAR_ANIMALS[h % AVATAR_ANIMALS.length];
  let t = Math.floor(h / AVATAR_ANIMALS.length) % HASH_TILES.length;
  while (HASH_SKIP.some((s) => same({ animal, tile: HASH_TILES[t] }, s))) t = (t + 1) % HASH_TILES.length;
  return look(animal, HASH_TILES[t]);
}

/** The default look: Claude, Codex, the user, a built-in teammate (by preset, handle without -N, or words in its role, as
 * faceLookKey), else a stable look from the name (hashedLook). */
export function defaultAvatar(who: AvatarWho): AvatarLook {
  const p = typeof who === "string" ? { handle: handleBase(who) } : who;
  if (typeof who === "string" && isNamedBot(p.handle)) return { ...AI_LOOKS[p.handle] };
  if (p.handle === "you" || p.kind === "human") return { ...YOU_LOOK };
  const key = faceLookKey(p);
  if (key && TEAMMATE_LOOKS[key]) return { ...TEAMMATE_LOOKS[key] };
  return hashedLook(p.handle);
}

/** The names a saved choice may be under, most specific first: preset, handle, handle without -N. */
function savedKeys(who: AvatarWho): string[] {
  // Permanent bot IDs are longer than the 24-character huddle handles.
  const id = (typeof who === "string" ? who : who.handle).replace(/^@/, "");
  if (/^[0-9a-f]{32}$/.test(id)) return [id];
  if (typeof who === "string") {
    const h = handleBase(who);
    return [h, h.replace(/-\d+$/, "")];
  }
  if (who.handle === "you" || who.kind === "human") return ["you"];
  const h = handleBase(who.handle);
  return [who.preset ? handleBase(who.preset) : "", h, h.replace(/-\d+$/, "")].filter(Boolean);
}

/** The avatar to draw: the saved choice (field by field) over the default. Damaged or missing data gives the default. */
export function avatarFor(who: AvatarWho, saved?: SavedAvatars | null): AvatarLook {
  const base = defaultAvatar(who);
  if (!saved || typeof saved !== "object") return base;
  for (const k of savedKeys(who)) {
    if (Object.prototype.hasOwnProperty.call(saved, k)) return { ...base, ...cleanAvatarLook(saved[k]) };
  }
  return base;
}

/** The name a choice is saved under: "claude", "codex", "you" or the teammate's name in handle form. */
export const avatarKey = (who: AvatarWho): string => savedKeys(who)[0];

/**
 * After teammate `name` was deleted (or a gallery add undone): true when its saved look should go too. `left`: the
 * teammates still there (this board and every board); a name one of them still has, an AI's, "you" and @main keep theirs.
 */
export function lookLeftBehind(name: string, left: { name: string }[], saved: SavedAvatars | null | undefined): boolean {
  const key = avatarKey(name);
  if (isNamedBot(key) || key === "you" || key === "main" || left.some((p) => avatarKey(p.name) === key)) return false;
  const e = cleanAvatarLook(saved?.[key]);
  return !!(e.animal || e.tile);
}

// ---- The AI badge and gallery looks ----

/** The AI badge's size (px) on a face `size` px wide: about 42% of it (the mockups), never under 12 px so the animal
 * still reads on a phone's small list rows, never over 40 px on the editor's big face. */
export function aiBadgeSize(size: number): number {
  return Math.min(40, Math.max(12, Math.round(size * 0.42)));
}

/** Which AIs wear each animal right now (their saved look, else their default), in AI_IDS order. */
export function aiAnimals(saved?: SavedAvatars | null): Map<AvatarAnimal, NamedBot[]> {
  const out = new Map<AvatarAnimal, NamedBot[]>();
  for (const ai of AI_IDS) {
    const a = avatarFor(ai, saved).animal;
    out.set(a, [...(out.get(a) ?? []), ai]);
  }
  return out;
}

/** The look sheet's mark under an animal some AI wears: "Codex uses this", "Claude and Codex use this"; "" for none.
 * `names` are the names the board shows (botName). */
export function usedByText(names: string[]): string {
  if (!names.length) return "";
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${who} ${names.length === 1 ? "uses" : "use"} this`;
}

/**
 * The look a teammate added from the gallery gets: its saved look if it has one (a look once given never changes by
 * itself), else its default (built-in or hashed), moved to the next animal in AVATAR_ANIMALS order when an AI wears that
 * animal now, so its face and its AI badge never look alike. The tile stays the default's. Pure: giveGalleryLook
 * (AvatarFace.tsx) saves it.
 */
export function galleryLook(handle: string, saved?: SavedAvatars | null): AvatarLook {
  const e = saved && typeof saved === "object" && Object.prototype.hasOwnProperty.call(saved, avatarKey(handle)) ? cleanAvatarLook(saved[avatarKey(handle)]) : {};
  if (e.animal) return avatarFor(handle, saved);
  const base = defaultAvatar(handle);
  const taken = aiAnimals(saved);
  const start = AVATAR_ANIMALS.indexOf(base.animal);
  for (let i = 0; i < AVATAR_ANIMALS.length; i++) {
    const animal = AVATAR_ANIMALS[(start + i) % AVATAR_ANIMALS.length];
    if (!taken.has(animal)) return { animal, tile: e.tile ?? base.tile };
  }
  return base; // every animal worn by an AI: can't happen with 12 animals and 4 AIs
}
