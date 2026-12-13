// "Say it simpler" shows under Claude's own replies only, and not under short ones (same rule as src/chat/simplify.ts).

export const SIMPLIFY_MIN_WORDS = 25;

export const replyText = (text: string) => text.replace(/^.*CKANBAN_RESULT:.*$/m, "").trim();

/** Fields of a reply that draw nothing in its row (quick replies show under the chat, not in the row). Any other field
 *  (questions, a card, mockups...) draws something, so the row stays. */
const DRAWS_NOTHING = new Set(["uuid", "at", "role", "kind", "text", "replies", "copied", "rewind"]);

/**
 * A reply with nothing to show: only the run's result line (as after a question form). Its row would be an empty
 * bubble with Claude's face, so the chat leaves it out. `files`: output cards under it keep it.
 */
export function blankReply(e: { role: string; kind: string; text: string }, files = false): boolean {
  if (e.role !== "assistant" || e.kind !== "text" || files || replyText(e.text)) return false;
  return Object.entries(e).every(([k, v]) => v === undefined || DRAWS_NOTHING.has(k));
}

interface Entry {
  role: "user" | "assistant";
  kind: string;
  text: string;
  commandOutput?: boolean;
  peer?: unknown;
  huddleId?: string;
}

export function simplifiable(e: Entry): boolean {
  return e.role === "assistant" && e.kind === "text" && !e.commandOutput && !e.peer && !e.huddleId
    && replyText(e.text).split(/\s+/).filter(Boolean).length >= SIMPLIFY_MIN_WORDS;
}
