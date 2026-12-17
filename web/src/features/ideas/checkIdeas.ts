import { api, type Idea } from "../../lib/api";
import { checkMessage } from "./ideasText";

/**
 * "Check and do it here" (one idea) and "Check all" (a box's open ideas): marks each idea `doing` on the server, then
 * sends one chat message from the user on this ticket, the same send as a typed message (a finished ticket starts
 * follow-up work; a running one reads it at its next step). The server marks an idea once under its lock, so a double
 * tap or a second view sends nothing more: only the ideas this call marked go in the message. If the send fails, those
 * ideas are put back to open. At most a ticket's 30 kept ideas, so marking them one by one is fine.
 */
export async function checkIdeas(slug: string, ticketId: string, ideas: Idea[]): Promise<void> {
  const marked = await Promise.allSettled(ideas.map((i) => api.answerIdea(slug, ticketId, i.id, "doing").then(() => i)));
  const mine = marked.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (mine.length === 0) {
    // None marked here: already answered elsewhere (409, nothing to say) or the board refused; say why.
    const no = marked.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (no) throw no.reason;
    return;
  }
  try {
    await api.chat(slug, ticketId, checkMessage(mine), { typed: false });
  } catch (e) {
    await Promise.all(mine.map((i) => api.answerIdea(slug, ticketId, i.id, "open").catch(() => null)));
    throw e;
  }
}
