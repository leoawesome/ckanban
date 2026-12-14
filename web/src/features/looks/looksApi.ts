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
}
export interface LookPage { id: string; name: string; description: string; kit: number; html: string }

export const listLooks = () => req<LooksList>("GET", "/api/looks");
export const readLook = (id: string) => req<LookPage>("GET", `/api/looks/${encodeURIComponent(id)}`);
