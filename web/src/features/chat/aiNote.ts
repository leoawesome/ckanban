// The one line at the top of a chat whose ticket runs on another AI than Claude (mockup d-codex-ticket): what the
// ticket can't do there. The buttons themselves are left out (Chat.tsx), so the line says why they are missing.

export interface AiNoteCaps {
  rewind: boolean;
  slashCommands: boolean;
}

/** "Runs on Codex: rewind, fork and the / menu aren't available on this ticket."; on a phone the shorter "Runs on
 *  Codex. Rewind and fork aren't available." (the / menu has no key there). */
export function aiNoteText(name: string, caps: AiNoteCaps, phone: boolean): string {
  const missing = [...(caps.rewind ? [] : ["rewind", "fork"]), ...(phone || caps.slashCommands ? [] : ["the / menu"])];
  if (!missing.length) return `Runs on ${name}.`;
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0];
  const are = missing.length > 1 ? "aren't" : "isn't";
  return phone ? `Runs on ${name}. ${list[0].toUpperCase()}${list.slice(1)} ${are} available.` : `Runs on ${name}: ${list} ${are} available on this ticket.`;
}
