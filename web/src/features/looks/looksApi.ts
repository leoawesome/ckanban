// The server's looks routes (contracts/api.md "Looks", rust/src/looks/): the user's looks in <data>/looks/.
import { req } from "../../lib/api";

/** One folder in the looks folder. ok false: it can't be used, and `problem` says why in plain words. id null: the
 *  folder name can't be a look's id. */
export interface LookEntry {
  id: string | null;
  name: string;
  description: string;
  kit: number | null;
  ok: boolean;
  problem: string | null;
}
export interface LooksList {
  /** The looks folder and the guide in it (full paths). */
  folder: string;
  guide: string;
  looks: LookEntry[];
  /** Folders left out of the list (it is capped). */
  more: number;
  /** The board's kit version and what each kit added (the guide's "What's new for looks"); missing on an older board. */
  boardKit?: number;
  whatsNew?: { kit: number; text: string }[];
}
export interface LookPage { id: string; name: string; description: string; kit: number; html: string }

export const listLooks = () => req<LooksList>("GET", "/api/looks");
export const readLook = (id: string) => req<LookPage>("GET", `/api/looks/${encodeURIComponent(id)}`);
/** "Make a copy to change": adds a look to the looks folder (the board checks it as `ckanban look install` does). */
export const addLook = (look: { id: string; name: string; description: string; kit: number; html: string }) =>
  req<{ id: string; name: string; kit: number; replaced: boolean }>("POST", "/api/looks", look);
/** Delete (the user only): the look's folder moves to `.old/<id>-<time>` in the looks folder (`kept`). */
export const deleteLook = (id: string) => req<{ id: string; kept: string }>("DELETE", `/api/looks/${encodeURIComponent(id)}`);
/** Undo a delete (the user only): puts the newest kept copy of the look back. */
export const restoreLook = (id: string) => req<{ id: string }>("POST", `/api/looks/${encodeURIComponent(id)}/restore`);
