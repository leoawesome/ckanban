import { toast } from "../../components/toast";
import { browserStore, loadSaved, save, type Store } from "../../lib/drafts";
import { draftText, type ChatDraft } from "./useChatSend";

/** The message box on screen: whose it is (its draft's key), what is in it, and how words get into it. */
export interface MessageBox { key: string; text: string; put: (text: string) => void }

/**
 * After Discard on a message that wasn't sent: "Message discarded" with Undo, which puts the words in the empty message
 * box of its own ticket (`key`), also when another ticket shows by then. What is in the box stays: Undo then says so and
 * waits. `box` reads the box at the press.
 */
export function offerDiscarded(m: { id: string; key: string; text: string }, box: () => MessageBox | null, store: Store | null = browserStore()): void {
  const same = `discarded ${m.id}`;
  const action = { label: "Undo", run: () => {
    const now = box();
    const here = now?.key === m.key ? now : null;
    const saved = here ? null : loadSaved<ChatDraft>(store, m.key);
    if ((here ? here.text : saved === null ? "" : draftText(saved)).trim()) {
      toast("Empty your message box first, then press Undo", { same, action, ms: 0 });
    } else if (here) here.put(m.text);
    else {
      save(store, m.key, { typed: m.text, noRestart: true } satisfies ChatDraft);
      toast("The message is back in its ticket's message box");
    }
  } };
  toast("Message discarded", { same, action });
}
