import { api } from "../../lib/api";
import { isImageFile } from "../../lib/attachText";
import { boxAt, pending, writeBox, type Part } from "./sharedDraft";
import { dropShare, shareCache, sharePath, type Shared } from "./shareIn";
import type { SharedForm } from "./useShareIn";

export type Picked = { reselect: true } | { key: string; bot: string; placed?: boolean } | { profile: string; form: SharedForm; parts: Part[] };
export const pickPath = (id: string) => sharePath(id) + "/picked";
export async function pin(id: string, pick: Picked) {
  await (await shareCache()).put(pickPath(id), Response.json(pick));
}

export async function upload(file: File, signal?: AbortSignal) {
  const { url, incomplete } = await api.uploadAttachment(file, signal);
  if (incomplete) throw new Error("The photo arrived incomplete.");
  return isImageFile(file) ? `![image](${url})` : `[${file.name}](${url})`;
}

/** Serialize short read/modify/write operations across windows. Never hold this lock over a network call. */
export const withBoxes = <T>(write: () => T) => navigator.locks?.request
  ? navigator.locks.request("share-drafts", write) : Promise.resolve(write());

// Each replacement and its receipt are a single storage write. Reload retries only missing links.
export async function deliver(id: string, key: string, share: Shared) {
  const mark = () => boxAt(key).marks?.find(m => m.id === id);
  for (const part of mark()?.parts ?? []) {
    if (!pending(part)) continue;
    if (!mark()?.parts.some(p => p.token === part.token)) continue;
    const file = share.pictures[part.index];
    if (!file) throw new Error("The file isn't available.");
    const link = await upload(file);
    await withBoxes(() => {
      const box = boxAt(key);
      const current = box.marks?.find(m => m.id === id)?.parts.find(p => p.token === part.token);
      if (!current || !box.v.includes(part.token)) return; // removed while uploading
      // A later share may have arrived while this one was uploading.
      for (const m of box.marks ?? []) m.before = m.before.replace(part.token, () => link);
      box.v = box.v.replace(part.token, () => link);
      current.token = link;
      writeBox(key, box);
    });
  }
  await dropShare(id);
}
