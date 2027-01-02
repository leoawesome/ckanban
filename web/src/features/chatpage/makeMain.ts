import { toast } from "../../components/toast";
import { api, type ChatPageState, type PageChat } from "../../lib/api";
import type { ChatPageData } from "./useChatPage";

/** Counts the changes: an answer to an earlier one doesn't take a newer one back. */
let newest = 0;

const withMain = (s: ChatPageState, bot: string): ChatPageState => {
  const chats = s.chats.map((c) => ({ ...c, main: c.bot === bot }));
  return { ...s, chats: [...chats.filter((c) => c.main), ...chats.filter((c) => !c.main)] };
};

/** Shows it at once and saves it; true once it is saved. A failed save puts the earlier state back and says why. */
async function save(page: ChatPageData, state: ChatPageState, bot: string): Promise<boolean> {
  const n = ++newest;
  page.put(withMain(state, bot));
  try {
    const s = await api.setChatPage({ main: bot });
    if (n === newest) page.put(s);
    return true;
  } catch (e) {
    // What came in meanwhile isn't in the earlier state: read it again too.
    if (n === newest) { page.put(state); page.reload(); }
    toast((e as Error).message, { tone: "error" });
    return false;
  }
}

/** Another main teammate, by a drop on the main one's tile or from its page in Team. For this page only: the default teammate,
 *  who gets new tickets, stays. */
export async function makeMain(page: ChatPageData, { bot, label }: PageChat): Promise<void> {
  const { state } = page;
  const before = state?.chats.find((c) => c.main)?.bot;
  if (!state || before === bot || !await save(page, state, bot)) return;
  toast(`${label} is your main teammate on Chat`, {
    same: "chat-page-main",
    action: before ? { label: "Undo", run: () => void undo(page, before) } : undefined,
  });
}

/** The message stands for a while: it goes back from the state as it is now, not from the one it was made with. */
async function undo(page: ChatPageData, before: string) {
  try { await save(page, await api.chatPage(), before); } catch (e) { toast((e as Error).message, { tone: "error" }); }
}
