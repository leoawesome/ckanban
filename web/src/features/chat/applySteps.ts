import { parentLink, type FamilyTicket } from "../family/family";

/** Where Not now puts a family move back: the link from before, an old plan's parentId too (it comes back as partOf). */
export function familyBack(t: Pick<FamilyTicket, "partOf" | "partOfVia" | "parentId">): string | null {
  return parentLink(t)?.id ?? null;
}

/**
 * The proposal card's Update ticket and Start work in order (kept DOM-free for tests): the family move first (when it
 * can't be made, nothing changes), then Start work's text write when the card hadn't written yet (write: true when it
 * wrote), then the update itself. Not now in the daemon's start box (isCancel: NotStarted) means nothing changes, and
 * so does any other error: the text write is undone and the family move goes back.
 */
export async function applySteps(io: {
  move?: () => Promise<unknown>;
  moveBack?: () => Promise<unknown>;
  write?: () => Promise<boolean>;
  unwrite?: () => Promise<unknown>;
  update: () => Promise<unknown>;
  isCancel: (e: unknown) => boolean;
}): Promise<"applied" | "cancelled"> {
  if (io.move) await io.move();
  let wrote = false;
  try {
    if (io.write) wrote = await io.write();
    await io.update();
    return "applied";
  } catch (e) {
    // Newest first; each step runs even when the one before failed.
    const back: unknown[] = [];
    if (wrote && io.unwrite) await io.unwrite().catch((err) => back.push(err));
    if (io.move && io.moveBack) await io.moveBack().catch((err) => back.push(err));
    if (!io.isCancel(e)) throw e;
    if (back.length) throw back[0];
    return "cancelled";
  }
}
