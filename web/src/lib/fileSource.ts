import { api, type FilesOf, type MacPath, type TicketFile } from "./api";
import { fileFinder } from "./fileLinkContext";

/** After "no such route" or "not you" the ticket's own routes answer for this long, then the Mac's are asked again. */
const AGAIN_MS = 60_000;
let refusedAt = -Infinity;
/** For tests. */
export const forgetRefusal = () => { refusedAt = -Infinity; };

/** The board is older than this page (its program restarts later than the page is built), or doesn't take this browser
 *  for the owner's. A missing file has its own words. */
const refused = (e: unknown) => {
  const { status, message } = e as { status?: number; message?: string };
  return status === 403 || (status === 404 && message === "not found");
};

/**
 * Where a chat's files come from. The owner gets any file on the Mac (`/api/mac-files`); somebody a ticket was shared with
 * (`look`), and the owner while the board refuses that, only what the ticket's own routes give (`T/file`): no menu, no
 * Edit. Without a ticket (the Chat page) there is nothing to fall back to.
 */
export function fileSource({ board, ticket, look }: { board: string; ticket?: string; look: boolean }) {
  const known = new Map<string, MacPath>();
  const mac = () => !look && Date.now() - refusedAt > AGAIN_MS;
  const where = (of?: string): FilesOf => {
    const t = of ?? ticket;
    return t ? { board, ticket: t } : { board };
  };
  async function first<T>(any: () => Promise<T>, own: ((ticket: string) => Promise<T>) | null, of?: string): Promise<T> {
    const t = of ?? ticket;
    if (mac() || !t || !own) {
      try { return await any(); } catch (e) {
        if (!refused(e)) throw e;
        refusedAt = Date.now();
        if (!t || !own) throw e;
      }
    }
    return own(t);
  }
  const find = fileFinder((paths) => first(async () => {
    if (!mac()) return []; // the Chat page, refused a moment ago
    const { found } = await api.findMacFiles(where(), paths);
    for (const [p, m] of Object.entries(found)) known.set(p, m);
    return Object.keys(found);
  }, async (t) => Object.keys((await api.findFiles(board, t, paths)).found)));
  return {
    board, ticket, find,
    about: (path: string) => known.get(path),
    /** `owner`: read by the Mac's routes, so Edit and the menu work on it. */
    read: (path: string, of?: string): Promise<{ file: TicketFile; owner: boolean }> =>
      first<{ file: TicketFile; owner: boolean }>(async () => ({ file: await api.macFile(where(of), path), owner: true }), async (t) => ({ file: await api.ticketFile(board, t, path), owner: false }), of),
    url: (path: string, { of, owner, download }: { of?: string; owner: boolean; download?: boolean }) =>
      owner ? api.macFileUrl(where(of), path, download) : api.ticketFileUrl(board, of ?? ticket ?? "", path, download),
    onMac: (path: string, action: "open" | "reveal", of?: string) => api.openMacFile(where(of), path, action),
  };
}
export type FileSource = ReturnType<typeof fileSource>;
