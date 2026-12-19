import { api, NotStarted, type Idea } from "../../lib/api";
import { checkMessage } from "./ideasText";

function status(error: unknown) {
  return (error as { status?: number } | null)?.status;
}

// The board keeps at most 30 ideas and claims each under its lock. A rejected
// mark never belongs in our message, even if the reply was lost after a write.
export async function checkIdeas(slug: string, ticketId: string, ideas: Idea[]) {
  const mine: Idea[] = [];
  const sent = new Map<string, string>();
  const retry: Idea[] = [];
  const notes: string[] = [];
  const uncertain: string[] = [];
  const marked = await Promise.allSettled(ideas.map(i => api.answerIdea(slug, ticketId, i.id, "doing")));
  marked.forEach((result, index) => {
    const idea = ideas[index];
    if (result.status === "fulfilled") {
      mine.push(idea);
    } else if (status(result.reason) === 409) {
      // The same status covers a competing claim and a lost reply to our own mark.
      const reason = result.reason?.message;
      if (reason === "A ticket was already made from this idea." || reason === "This idea was already dismissed.") {
        notes.push(`${idea.title}: ${reason}`);
      } else {
        notes.push(`${idea.title} is already marked. Delivery unconfirmed. Check the ticket chat.`);
      }
    } else if (status(result.reason) === 404) {
      notes.push(`No longer available: ${idea.title}`);
    } else {
      const code = status(result.reason);
      notes.push(code && code < 500 && code !== 408
        ? `Not sent: ${idea.title}. ${result.reason.message}`
        : `${idea.title}: Mark unconfirmed. Left out of this message. Check the ticket chat.`);
      retry.push(idea);
    }
  });
  if (mine.length) {
    const titles = mine.map(i => i.title).join(", ");
    try {
      await api.chat(slug, ticketId, checkMessage(mine), { typed: false });
      // Only this view saw both replies. A later mark must not inherit this receipt.
      marked.forEach((result, index) => {
        const id = ideas[index].id;
        const card = result.status === "fulfilled" && result.value?.ideaCards?.[id];
        if (card && card.state === "doing" && card.at) sent.set(id, card.at);
      });
      if (notes.length) notes.unshift(`Sent for review: ${titles}`);
    } catch (error) {
      const code = status(error);
      // Even after a definite refusal, "open" cannot compare claim owners.
      // A newer doing mark could be cleared. A 500 can also follow enqueue.
      const refused = error instanceof NotStarted || (code && code >= 400 && code < 500 && code !== 408);
      uncertain.push(refused
        ? `Chat refused the message for ${titles}. Check the ticket chat before taking action.`
        : `Delivery unconfirmed for ${titles}. Check the ticket chat.`);
    }
  }
  return { message: [...notes, ...uncertain].join("\n"), retry, uncertain, sent };
}
