// An animated avatar for the user or a teammate, at any size: a 3D animal (three/) on its round tile, with the
// mood ring and corner badge over it (AvatarFrame.tsx). Small faces play the baked loop of their mood (an image strip
// moved by a CSS transform, so the browser plays it off the main thread; no canvas per face); `live` faces (the editor's
// preview, the chat's working row) draw the 3D animal live, turning to the pointer. The flat animal (animals.ts, inline
// SVG with CSS motion) shows while a loop is being made and whenever 3D can't run. All motion is still under
// prefers-reduced-motion and paused by data-still (styles.css .av, .av3). Decorative (aria-hidden): callers say the
// state in words next to it. useAvatar gives the look to draw for a name: the user's saved choice (shared by every
// board) or the default.
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { watchFaceMotion } from "./faceMotion";
import { req } from "../../lib/api";
import { animalMarkup } from "./animals";
import { AvatarOverlay, AvatarTileSvg, CornerSpinner, MoodRing, PausedFilter, TileFill } from "./AvatarFrame";
import type { Teammates } from "../../lib/api/types/huddle";
import { avatarFor, avatarKey, botName, historicLook, cleanAvatarLook, isNamedBot, type NamedBot, type AvatarLook, type AvatarMood, type AvatarWho, type FaceMood, type SavedAvatars, galleryLook, lookLeftBehind } from "./avatarLook";
import { startEngine, usePicture, useSupport3D } from "./face3d";
import { faceShow, stripStyle } from "./face3dPlan";
import { stillOffscreen } from "../chat/stillOffscreen";
import { CLIPS } from "./three/clips";
import type { LiveView } from "./three/avatar3d";

export interface AvatarFaceProps {
  /** The animal and tile (avatarFor / useAvatar give it for a name). */
  look: AvatarLook;
  /** "paused" draws the idle animal greyed with a clock badge. */
  mood?: FaceMood;
  /** Square, in px. Below 24 the corner badge is left out. */
  size?: number;
  className?: string;
  /** Draw the 3D animal live (it follows the pointer, blinks, hops when done). Only for one or two big faces on a
   *  screen: every other face plays its baked loop. */
  live?: boolean;
  /** Always the flat animal, no 3D loop (the AI badge: a tiny face isn't worth a baked strip). */
  flat?: boolean;
}

/** One avatar. Decorative: put the state in words next to it. */
export function AvatarFace({ look: raw, mood: shown = "idle", size = 40, className, live = false, flat = false }: AvatarFaceProps) {
  // A look from anywhere (an old cache, a hand-made object) still draws: unknown fields fall back to Claude's default.
  const look: AvatarLook = { ...avatarFor("claude"), ...cleanAvatarLook(raw) };
  // Paused plays the idle animal (there is no paused loop): the grey and the clock are drawn over it.
  const paused = shown === "paused";
  const mood: AvatarMood = paused ? "idle" : shown;
  const p = { look, mood, paused, size, className };
  const support = useSupport3D();
  // A live face shows the flat animal for the moment before its first live picture, rather than baking a big strip.
  const strip = usePicture(look.animal, mood, size, !live && !flat);
  if (flat) return <FlatFace {...p} />;
  if (live && faceShow({ support, live, liveOn: true, hasStrip: false }) === "live") {
    return <LiveFace {...p} strip={strip} />;
  }
  return faceShow({ support, live: false, liveOn: false, hasStrip: !!strip }) === "strip"
    ? <StripFace {...p} strip={strip!} />
    : <FlatFace {...p} />;
}

interface FaceProps {
  look: AvatarLook;
  /** The animal's mood (idle when paused). */
  mood: AvatarMood;
  paused: boolean;
  size: number;
  className?: string;
}

/** The classes of a face: "av <mood>", "paused" when paused, then the caller's. */
const faceClass = (base: string, mood: AvatarMood, paused: boolean, className?: string) =>
  `${base} ${mood}${paused ? " paused" : ""}${className ? ` ${className}` : ""}`;
/** The mood the ring and badge show. */
const markMood = (mood: AvatarMood, paused: boolean): FaceMood => (paused ? "paused" : mood);

/** The flat animal: inline SVG with CSS motion. */
function FlatFace({ look, mood, paused, size, className }: FaceProps) {
  // The gradient id is this face's own: a shared one would resolve to the first copy on the page, which may sit in a
  // hidden panel and then draws nothing.
  const id = `avg${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const spinner = mood === "working" && size >= 24;
  const face = (
    <svg className={spinner ? undefined : faceClass("av", mood, paused, className)} width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      {paused && <PausedFilter id={`${id}p`} />}
      <g className="av-body" filter={paused ? `url(#${id}p)` : undefined}>
        <TileFill tile={look.tile} id={id} />
        {/* Fixed artwork built in animals.ts from the known animal and mood only (no text from anywhere else). */}
        <g className="head" dangerouslySetInnerHTML={{ __html: animalMarkup(look.animal, mood) }} />
      </g>
      <MoodRing mood={markMood(mood, paused)} size={size} />
    </svg>
  );
  if (!spinner) return face;
  return (
    <span className={faceClass("av av3", mood, paused, className)} style={sizeVar(size)} aria-hidden="true">
      {face}
      <CornerSpinner />
    </span>
  );
}

/** The face's size as --av (styles.css .av3), not an inline width: a slot rule such as `.turn-av .av` (the phone's
 *  24 px chat turn) still wins over it, as it does over the flat face's width attribute. */
const sizeVar = (size: number) => ({ "--av": `${size}px` }) as CSSProperties;

/** The 3D animal from a baked strip: the tile, the strip in the round clip, the ring and badge. */
function StripFace({ look, mood, paused, size, className, strip }: FaceProps & { strip: string }) {
  return (
    <span className={faceClass("av av3", mood, paused, className)} style={sizeVar(size)} aria-hidden="true">
      <AvatarTileSvg tile={look.tile} size={size} className="av-body" />
      <span className="av3-clip av-body"><StripImg mood={mood} strip={strip} /></span>
      <AvatarOverlay mood={markMood(mood, paused)} size={size} />
    </span>
  );
}

/** The baked loop itself, for a clip (.av3-clip) that is already there: AvatarFace and the desk faces (DeskFace.tsx). */
export function StripImg({ mood, strip }: { mood: AvatarMood; strip: string }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = ref.current, face = img?.closest(".av3");
    const { loop, fps } = CLIPS[mood];
    if (!img || !face || !loop) return;
    const stop = stillOffscreen(face);
    const unwatch = watchFaceMotion(img, "av3-run", fps);
    return () => {
      unwatch();
      stop();
    };
  }, [mood, strip]);
  // key: a new mood starts its clip from the first frame (done hops once on arrival).
  return <img ref={ref} key={`${mood}|${strip}`} className="av3-strip" src={strip} alt="" draggable={false} style={stripStyle(mood)} />;
}

/** The live 3D animal: the shared 3D context draws into this face's canvas every frame while it is on screen. Until
 *  the first live picture is drawn the strip (or the flat animal) shows; if 3D can't run, the flat face replaces it. */
function LiveFace({ look, mood, paused, size, className, strip }: FaceProps & { strip: string | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<LiveView | null>(null);
  const latest = useRef({ animal: look.animal, mood });
  latest.current = { animal: look.animal, mood };
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let dead = false;
    void startEngine().then((m) => {
      if (dead) return;
      const v = m && canvas.current ? m.liveView(canvas.current, latest.current) : null;
      view.current = v;
      setOn(!!v);
    });
    return () => {
      dead = true;
      view.current?.destroy();
      view.current = null;
    };
  }, []);
  useEffect(() => view.current?.set({ animal: look.animal, mood }), [look.animal, mood, on]);
  const p = { look, mood, paused, size };
  if (on === false) return strip ? <StripFace {...p} className={className} strip={strip} /> : <FlatFace {...p} className={className} />;
  return (
    <span className={faceClass("av av3 live", mood, paused, className)} style={sizeVar(size)} aria-hidden="true">
      <AvatarTileSvg tile={look.tile} size={size} className="av-body" />
      <span className="av3-clip av-body">
        <canvas ref={canvas} className="av3-live" />
        {!on && (strip ? <StripImg mood={mood} strip={strip} /> : <FlatFace {...p} paused={false} className="av3-wait" />)}
      </span>
      <AvatarOverlay mood={markMood(mood, paused)} size={size} />
    </span>
  );
}

// ---- Saved choices: one copy for the page, loaded once, changed at once on a pick and confirmed by the server ----

let saved: SavedAvatars | null = null;
let loading: Promise<void> | null = null;
/** Counts changes, so only the newest one's answer is shown (an older answer arriving late would undo a newer pick). */
let changes = 0;
const listeners = new Set<() => void>();
const publish = (next: SavedAvatars) => {
  saved = next;
  for (const f of listeners) f();
};

let writing = 0;
let refreshAfterWrite = false;

export function loadAvatars(force = false): Promise<void> {
  if (writing) {
    if (force) refreshAfterWrite = true;
    return Promise.resolve();
  }
  if (!loading || force) {
    const version = changes;
    const read = req<SavedAvatars>("GET", "/api/avatars").then(v => {
      if (loading === read && version === changes) publish(v && typeof v === "object" ? v : {});
    }, () => {
      if (loading === read) loading = null;
    });
    loading = read;
  }
  return loading;
}

// The event for our own write can arrive before its response. Keep the optimistic
// choice visible and catch up once, including any changes made on another board.
function finishWrite() {
  if (--writing === 0 && refreshAfterWrite) {
    refreshAfterWrite = false;
    void loadAvatars(true);
  }
}

/** Shows `next` everywhere at once, then sends the change. On failure the choices as they were come back (and are
 * reloaded from the server) and the error is thrown for the caller to say so. */
async function change(next: SavedAvatars, send: () => Promise<SavedAvatars>): Promise<SavedAvatars> {
  const before = saved ?? {};
  writing++;
  const n = ++changes;
  publish(next);
  try {
    const stored = await send();
    if (n === changes) publish(stored && typeof stored === "object" ? stored : {});
    return stored;
  } catch (e) {
    if (n === changes) {
      publish(before);
      void loadAvatars(true);
    }
    throw e;
  } finally {
    finishWrite();
  }
}

/** Saves the user's choice for "claude", "you" or a teammate (every board). Returns the choices as stored. */
export async function saveEditFace(slug: string, name: string, editTarget: string, expectedFace: SavedAvatars[string] | null, look: AvatarLook | null) {
  writing++;
  const n = ++changes;
  try {
    const stored = await req<SavedAvatars>("PUT", `/api/avatars/${encodeURIComponent(name)}/teammate`, { slug, editTarget, expectedFace, look });
    if (n === changes) publish(stored);
    return stored[name] ?? null;
  } finally {
    finishWrite();
  }
}

const copying = new Set<string>();

/** Only original teammates need this one-time copy. A simultaneous edit on another board wins. */
export async function copyHistoricFaces(team: Teammates) {
  await loadAvatars();
  if (!saved) return;
  for (const rows of [team.teammates, team.legacyOwners ?? []]) {
    for (const row of rows) {
      const id = row.botId;
      if (!id || copying.has(id)) continue;
      const look = historicLook(row, saved);
      const origin = row.origin;
      if (!look || !origin) continue;
      const expectedSource = saved[origin] ?? null;
      copying.add(id);
      try {
        await change({ ...saved, [id]: look }, () =>
          req<SavedAvatars>("PUT", "/api/avatars/" + encodeURIComponent(id) + "?faces=2", { ...look, expectedFace: null, origin, expectedSource }));
      } catch (error) {
        // change() refreshes the server snapshot on a 409. Do not replace a newer pick.
        if ((error as { status?: number }).status !== 409) console.warn("Could not copy the previous face", error);
      } finally {
        copying.delete(id);
      }
    }
  }
}

export function saveAvatar(who: AvatarWho, look: AvatarLook): Promise<SavedAvatars> {
  const key = avatarKey(who), cur = saved ?? {};
  const body = { animal: look.animal, tile: look.tile };
  return change({ ...cur, [key]: { ...(cur[key] ?? {}), ...body } }, () => req<SavedAvatars>("PUT", `/api/avatars/${encodeURIComponent(key)}?faces=2`, body));
}

/**
 * Gives a teammate added from the gallery its look and saves it (every board), so it never changes by itself later:
 * the look it already has saved, else galleryLook (its default, moved off any animal an AI wears now). Waits for the
 * saved choices first. Returns the look; a failed save throws (the look still shows until the page reloads).
 */
export async function giveGalleryLook(handle: string): Promise<AvatarLook> {
  await loadAvatars();
  const cur = saved ?? {};
  const look = galleryLook(handle, cur);
  const e = cur[avatarKey(handle)];
  if (e && typeof e === "object" && cleanAvatarLook(e).animal) return look;
  await saveAvatar(handle, look);
  return look;
}

/**
 * A teammate was renamed: its saved look (if any) moves to the new name, so the face stays the same. The server's
 * rename doesn't move looks. Waits for the saved choices first; a failed save throws.
 */
export async function moveLook(from: string, to: string): Promise<void> {
  await loadAvatars();
  const e = cleanAvatarLook((saved ?? {})[avatarKey(from)]);
  if (!e.animal && !e.tile) return;
  await saveAvatar(to, { ...avatarFor(from, saved), ...e });
  await resetAvatar(from);
}

/**
 * A teammate was deleted (or its gallery add undone): its saved look goes too, unless a teammate in `left` (the list
 * the delete answered with) still has the name. Waits for the saved choices first; a failed delete throws.
 */
export async function dropLook(name: string, left: { name: string }[]): Promise<void> {
  await loadAvatars();
  if (lookLeftBehind(name, left, saved)) await resetAvatar(name);
}

/** Drops the saved choice: the default look comes back (a named bot's name stays). */
export function resetAvatar(who: AvatarWho): Promise<SavedAvatars> {
  const key = avatarKey(who), cur = saved ?? {};
  const { [key]: old, ...rest } = cur;
  const name = isNamedBot(key) && old?.name;
  return change(name ? { ...rest, [key]: { name } } : rest, () => req<SavedAvatars>("DELETE", `/api/avatars/${encodeURIComponent(key)}?faces=2`));
}

/** Every saved choice (empty until loaded); re-renders when one changes. */
export function useSavedAvatars(): SavedAvatars {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    listeners.add(f);
    void loadAvatars();
    return () => void listeners.delete(f);
  }, []);
  return saved ?? {};
}

/** The look to draw for "claude", "you", a teammate name or handle, or a huddle participant. */
export function useAvatar(who: AvatarWho): AvatarLook {
  return avatarFor(who, useSavedAvatars());
}

/** Software labels are independent of the face store. */
export function useBotName(bot: NamedBot): string {
  return botName(null, bot);
}
