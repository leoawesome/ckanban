// "Ideas I didn't act on": changes a run left alone because the ticket didn't ask for them (the ticket's `ideas`).
// No imports from lib/api: root tsc checks this file's test without the browser's types.
type Idea = { id: string; at: string; title: string; why: string };

/** Ideas the user hasn't answered yet (made into a ticket, dismissed, or sent to Claude to check), oldest first. */
export function openIdeas<I extends Idea>(t: { ideas?: I[]; ideaCards?: Record<string, unknown> }): I[] {
  return (t.ideas ?? []).filter((i) => !t.ideaCards?.[i.id]);
}

/** The card chip: "1 idea", "3 ideas". */
export function ideasChipText(n: number): string {
  return `${n} idea${n === 1 ? "" : "s"}`;
}

/** Each run's ideas as one group, placed by its run's end time in the chat. */
export function ideaGroups<I extends Idea>(ideas: I[]): { at: string; ideas: I[] }[] {
  const out: { at: string; ideas: I[] }[] = [];
  for (const i of ideas) {
    const g = out[out.length - 1];
    if (g && g.at === i.at) g.ideas.push(i);
    else out.push({ at: i.at, ideas: [i] });
  }
  return out;
}

export const IDEAS_TITLE = "Ideas your teammate didn't act on";
export const IDEAS_WHY = "Your teammate kept to what this ticket asked. Have your teammate check one and do it here, make it a Backlog ticket, or dismiss it.";

/** The "Check all N and do the good ones" button, shown when 2 or more ideas in a box are still open. */
export function checkAllText(n: number): string {
  return `Check all ${n} and do the good ones`;
}

function quoted(i: Idea): string {
  const title = i.title.trim().replace(/"/g, "'");
  const why = i.why.trim();
  return why ? `"${title}" (${why})` : `"${title}"`;
}

/** The chat message "Check and do it here" (one idea) or "Check all" (several) sends to this ticket's Claude. */
export function checkMessage(ideas: Pick<Idea, "title" | "why">[]): string {
  if (ideas.length === 1) {
    return `Look again at this idea: ${quoted(ideas[0] as Idea)}. Does it make sense? If yes, do it on this ticket now, without asking me again. If not, tell me why in a line or two.`;
  }
  const list = ideas.map((i, n) => `${n + 1}. ${quoted(i as Idea)}`).join("\n");
  return `Look again at these ${ideas.length} ideas:\n${list}\n\nFor each, say in a line whether it makes sense. Do the ones that do on this ticket right away, without asking me again, and say briefly why you skipped the others.`;
}
