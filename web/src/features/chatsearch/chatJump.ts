// A jump to one message of a ticket's chat, asked for by ⌘K's "In chats" group (CommandBar.tsx). Without a message it
// only opens a task found by its title, in the same place.
//
// The jump outlives the click: the ticket panel may still be opening (or another board loading). The panel switches to
// its Chat tab, the chat loads older pages until the message is there, then scrolls to it and rings it (Chat.tsx). A
// task without a card of its own is shown in its main ticket's chat: that chat opens the task's panel, whose chat
// takes the jump.
import { useEffect, useState } from "react";

export interface ChatJump {
  board: string;
  /** The ticket whose chat has the message. */
  ticket: string;
  /** Where it opens: the ticket itself, or the main ticket whose chat shows the task. */
  openIn: string;
  /** The message; null: open the task and stay at its chat's end. */
  uuid: string | null;
  query: string;
  /** Moves on with every request, so asking for the same message again jumps again. */
  n: number;
}

let pending: ChatJump | null = null;
let seq = 0;
const listeners = new Set<() => void>();

export function requestChatJump(j: Omit<ChatJump, "n">): void {
  pending = { ...j, n: ++seq };
  for (const f of listeners) f();
}

/** The pending jump (null once taken or replaced). */
export const pendingJump = (): ChatJump | null => pending;

/** Marks this jump done (a newer one stays). */
export function finishJump(j: ChatJump): void {
  if (pending?.n !== j.n) return;
  pending = null;
  for (const f of listeners) f();
}

/** The pending jump, redrawn when it changes. */
export function useChatJump(): ChatJump | null {
  const [j, setJ] = useState(pending);
  useEffect(() => {
    const on = () => setJ(pending);
    listeners.add(on);
    on();
    return () => { listeners.delete(on); };
  }, []);
  return j;
}
