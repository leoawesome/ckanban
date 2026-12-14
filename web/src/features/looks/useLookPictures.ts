// The kit's "pictures" message: Claude's animal in every mood, flat and as the baked 3D loops the board already makes
// for its faces (avatar/face3d.ts), so looks never draw animals of their own. The loops are handed over as data: URLs
// (a look's frame has no origin of its own, so it can't read the board's blob: URLs).
import { useEffect, useMemo, useState } from "react";
import { animalMarkup, tileOf } from "../avatar/animals";
import { useAvatar, useClaudeName } from "../avatar/AvatarFace";
import { usePicture } from "../avatar/face3d";
import { stillIndex } from "../avatar/face3dPlan";
import { CLIPS, clipMs } from "../avatar/three/clips";
import type { AvatarMood } from "../avatar/avatarLook";
import { KIT_VERSION, ROLE_NAMES, type KitPictures, type KitRole } from "./kit";

/** The CSS size the loops are baked for: big enough for a desk in an office, small enough to bake quickly. */
const SIZE = 64;

/** blob: URL to data: URL, once each (the loops don't change while the page is open). */
const asData = new Map<string, Promise<string | null>>();
function dataUrl(blobUrl: string): Promise<string | null> {
  let p = asData.get(blobUrl);
  if (!p) {
    p = fetch(blobUrl).then((r) => r.blob()).then((b) => new Promise<string | null>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(typeof fr.result === "string" ? fr.result : null);
      fr.onerror = () => res(null);
      fr.readAsDataURL(b);
    })).catch(() => null);
    asData.set(blobUrl, p);
  }
  return p;
}

const flatSvg = (animal: Parameters<typeof animalMarkup>[0], mood: AvatarMood) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40">${animalMarkup(animal, mood)}</svg>`)}`;

const ROLE_TOKENS: Record<KitRole, string> = { build: "agent-build", fix: "agent-fix", test: "agent-test", explore: "agent-explore", review: "agent-review", task: "muted" };

/** The "pictures" message for the look in use; null until the page has what it needs. `colors`: the board's tokens. */
export function useLookPictures(enabled: boolean, colors: Record<string, string>): KitPictures | null {
  const look = useAvatar("claude");
  const name = useClaudeName();
  // One hook per mood, always in the same order (the moods are a fixed list).
  const strips: Record<AvatarMood, string | null> = {
    idle: usePicture(look.animal, "idle", SIZE, enabled),
    thinking: usePicture(look.animal, "thinking", SIZE, enabled),
    working: usePicture(look.animal, "working", SIZE, enabled),
    waiting: usePicture(look.animal, "waiting", SIZE, enabled),
    done: usePicture(look.animal, "done", SIZE, enabled),
    failed: usePicture(look.animal, "failed", SIZE, enabled),
  };
  const key = Object.values(strips).join("|");
  const [data, setData] = useState<Partial<Record<AvatarMood, string>>>({});
  useEffect(() => {
    let live = true;
    for (const [mood, url] of Object.entries(strips) as [AvatarMood, string | null][]) {
      if (!url) continue;
      void dataUrl(url).then((d) => {
        if (live && d) setData((was) => (was[mood] === d ? was : { ...was, [mood]: d }));
      });
    }
    return () => { live = false; };
  }, [key]);
  const colorKey = ROLE_TOKENS.build in colors ? JSON.stringify(colors) : "";
  return useMemo(() => {
    if (!enabled) return null;
    const moods = Object.fromEntries((Object.keys(CLIPS) as AvatarMood[]).map((m) => {
      const src = data[m];
      return [m, {
        flat: flatSvg(look.animal, m),
        strip: src ? { src, frames: CLIPS[m].frames, ms: clipMs(m), loop: CLIPS[m].loop, still: stillIndex(m) } : null,
      }];
    })) as KitPictures["moods"];
    const roles = Object.fromEntries((Object.keys(ROLE_NAMES) as KitRole[]).map((r) => [r, { name: ROLE_NAMES[r], color: colors[ROLE_TOKENS[r]] ?? "" }])) as KitPictures["roles"];
    const t = tileOf(look.tile);
    return { type: "pictures", kit: KIT_VERSION, claude: { name, animal: look.animal, tile: look.tile, tileColors: { a: t.a, b: t.b } }, moods, roles };
  }, [enabled, data, look.animal, look.tile, name, colorKey]);
}
