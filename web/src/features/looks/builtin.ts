/// <reference types="vite/client" />
// Looks that ship with the app. Board (the plain columns) is the board itself, not a frame. Every other built-in look
// is a folder here, `builtin/<id>/look.json` plus `index.html`, written only against the kit (contracts/looks.md),
// exactly like a user's look: it runs in the same locked-down frame. Adding a folder is all it takes to add one.
import { KIT_VERSION } from "./kit";

export interface BuiltinLook { id: string; name: string; description: string; kit: number; load: () => Promise<string> }

/** The plain board's entry in the Looks list. */
export const BOARD_LOOK = { id: "board", name: "Board", description: "The plain columns" } as const;

const manifests = import.meta.glob<{ name?: string; description?: string; kit?: number }>("./builtin/*/look.json", { eager: true, import: "default" });
const pages = import.meta.glob<string>("./builtin/*/index.html", { query: "?raw", import: "default" });

const idOf = (path: string) => path.split("/")[2];

/** The built-in looks other than Board, by name. Pages load only when a look is used. */
export const BUILTIN_LOOKS: BuiltinLook[] = Object.entries(manifests).flatMap(([path, m]) => {
  const id = idOf(path);
  const page = pages[`./builtin/${id}/index.html`];
  if (!page) return [];
  return [{ id, name: m.name ?? id, description: m.description ?? "", kit: m.kit ?? KIT_VERSION, load: page }];
}).sort((a, b) => a.name.localeCompare(b.name));
