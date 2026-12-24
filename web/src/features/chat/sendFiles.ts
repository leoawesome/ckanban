import type { OutputFile, SendCard, Ticket } from "../../lib/api";

/** A ticket's Outputs list as far as it is known: `unsure`: it couldn't be read, or is cut, so a file not in it may still be there. */
export type Listing = { files: readonly OutputFile[]; state: "loading" | "ready" | "unsure" };

/** The server lists at most this many files (MAX_OUTPUT_FILES in rust/board/crates/git/src/git/files.rs), newest first. */
const LIST_MAX = 2000;
export const listing = (files: readonly OutputFile[]): Listing => ({ files, state: files.length < LIST_MAX ? "ready" : "unsure" });

/** What a card's file is: `of`: the ticket whose Outputs hold it, `name`: its path in there. Without them only its name is shown. */
export type SendFile = { path: string; of?: string; name?: string };

const inside = (dir: string, path: string) => {
  if (!path.startsWith(`${dir}/`)) return null;
  const name = path.slice(dir.length + 1);
  // "..", "." and empty parts would make the browser ask for another address.
  return name.split("/").every((p) => p && p !== "." && p !== "..") ? name : null;
};

/**
 * A card's files, each with the Outputs folder it lies in: this ticket's or, for a message a task offered, that task's.
 * The page asks the board only for those; any other path keeps just its name.
 */
export function sendFiles(card: Pick<SendCard, "files" | "from">, ticket: Pick<Ticket, "id" | "outputDir">): SendFile[] {
  const own = ticket.outputDir, end = `/${ticket.id}/outputs`;
  const dirs = own ? [{ of: ticket.id, dir: own }] : [];
  if (own?.endsWith(end) && card.from) dirs.push({ of: card.from, dir: `${own.slice(0, -end.length)}/${card.from}/outputs` });
  return (card.files ?? []).map((path) => {
    for (const { of, dir } of dirs) {
      const name = inside(dir, path);
      if (name) return { path, of, name };
    }
    return { path };
  });
}
