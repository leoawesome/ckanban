// "Ideas I didn't act on": changes a run left alone because the ticket didn't ask for them (the ticket's `ideas`).
// No imports from lib/api: root tsc checks this file's test without the browser's types.
type Idea = { id: string; at: string; title: string; why: string };

/** Ideas the user hasn't made into a ticket or dismissed yet, oldest first. */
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

export const IDEAS_TITLE = "Ideas Claude didn't act on";
export const IDEAS_WHY = "Claude kept to what this ticket asked. Make any of these a Backlog ticket, or dismiss it.";
