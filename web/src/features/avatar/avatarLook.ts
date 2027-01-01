// Avatar looks (AvatarFace.tsx draws them): an animal on a coloured tile. The lists, the default look for the
// user and every teammate, and the lookup that puts a saved choice over the default. Saved choices come from the daemon
// (GET /api/avatars, <home>/avatars.json); the server keeps the same lists and the same clean rule.
import { faceLookKey, handleBase } from "../huddle/huddleText";

/** The animals, in the editor's order. The server has the same list. */
const HASH_ANIMALS = ["penguin", "lion", "tiger", "fox", "panda", "owl", "cat", "bear", "rabbit", "koala", "frog", "dog"] as const;
export const AVATAR_ANIMALS = [...HASH_ANIMALS, "monkey", "cockatoo", "beaver", "elephant"] as const;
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

/** Permanent teammate IDs, the human profile and retained legacy entries. */
export type SavedAvatars = Record<string, Partial<AvatarLook> & { name?: string }>;

export const BOT_NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini", grok: "Grok" } as const;
export type NamedBot = keyof typeof BOT_NAMES;
export const isNamedBot = (k: string): k is NamedBot => Object.prototype.hasOwnProperty.call(BOT_NAMES, k);
/** Product names ignore retired software nicknames. */
export function botName(_saved: SavedAvatars | null | undefined, bot: NamedBot): string {
  return BOT_NAMES[bot];
}


const look = (animal: AvatarAnimal, tile: AvatarTile): AvatarLook => ({ animal, tile });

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
export type AvatarWho = string | { botId?: string; handle: string; role?: string | null; preset?: string | null; kind?: string | null };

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
// Preserve historical tile choices for existing teammates. No animal is reserved.
const HASH_SKIP: AvatarLook[] = [look("fox", "cream"), look("owl", "mint"), look("rabbit", "navy"), look("cat", "coral"), YOU_LOOK, look("fox", "navy")];

/** A stable look for a teammate with no built-in one: FNV-1a of its handle without -N picks the animal and the tile.
 * It never lands on Claude's, Codex's or the user's look (the next tile instead). */
export function hashedLook(handle: string): AvatarLook {
  let h = 0x811c9dc5;
  for (const c of handleBase(handle).replace(/-\d+$/, "")) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  h >>>= 0;
  const animal = HASH_ANIMALS[h % HASH_ANIMALS.length];
  let t = Math.floor(h / HASH_ANIMALS.length) % HASH_TILES.length;
  while (HASH_SKIP.some((s) => same({ animal, tile: HASH_TILES[t] }, s))) t = (t + 1) % HASH_TILES.length;
  return look(animal, HASH_TILES[t]);
}

/** Prefer permanent identity over a temporary huddle role or handle. */
export function defaultAvatar(who: AvatarWho): AvatarLook {
  const p = typeof who === "string" ? { handle: handleBase(who) } : who;
  if (p.kind !== "human" && p.botId) return defaultAvatar(p.botId);
  if (p.handle === "you" || p.kind === "human") return { ...YOU_LOOK };
  const key = faceLookKey(p);
  if (key && TEAMMATE_LOOKS[key]) return { ...TEAMMATE_LOOKS[key] };
  return hashedLook(p.handle);
}

/** The names a saved choice may be under, most specific first: preset, handle, handle without -N. */
function savedKeys(who: AvatarWho): string[] {
  if (typeof who !== "string" && who.kind === "human") return ["you"];
  if (typeof who !== "string" && who.botId) return [who.botId];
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

/** The permanent ID, human profile or legacy preset key. */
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

/** Gallery previews use the same palette as every teammate. */
export const galleryLook = avatarFor;

// Upgrade only. Never infer a link from the current provider, name or handle.
const historicDefaults: Record<NamedBot, AvatarLook> = {
  claude: look("fox", "cream"), codex: look("owl", "mint"),
  gemini: look("rabbit", "navy"), grok: look("cat", "coral"),
};

export function historicLook({ botId, origin }: { botId?: string | null; origin?: string | null }, saved: SavedAvatars): AvatarLook | null {
  if (!botId || !origin || !isNamedBot(origin) || Object.hasOwn(saved, botId)) return null;
  return { ...historicDefaults[origin], ...cleanAvatarLook(saved[origin]) };
}
