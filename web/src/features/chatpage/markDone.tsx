import { api, COLUMNS, type PageTicket } from "../../lib/api";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { noteOwnAction } from "../helper/sounds";
import { maySetDone } from "../share/store";
import { doneWords } from "../ship/shipEvents";

/** Mark done from the Chat page, on any board, with the board's own message and its Undo (as the Inbox does it). */
export async function markDone(t: Pick<PageTicket, "board" | "id" | "title">): Promise<void> {
  // Done ends sharing: asked first.
  if (!(await maySetDone(t.board, t.id))) return;
  const own = () => noteOwnAction(`${t.board}/${t.id}`);
  own();
  try {
    const before = await api.ticket(t.board, t.id).catch(() => null);
    const tracked = !!before?.tracking?.on;
    await api.updateTicket(t.board, t.id, { status: "done", sawStatus: "review", ...(tracked ? { tracking: false } : {}) });
    toast(<>{doneWords(before)}: <b>{t.title}</b></>, before && before.status !== "done" ? {
      action: {
        label: "Undo",
        run: () => {
          own();
          void api.updateTicket(t.board, t.id, { status: before.status, order: before.order, ...(tracked ? { tracking: true } : {}) })
            .catch((e) => tapFailed(e, "move", t.title, ` to ${COLUMNS.find((c) => c.id === before.status)?.label ?? before.status}`));
        },
      },
    } : undefined);
  } catch (e) {
    tapFailed(e, "mark", t.title, " done");
  }
}
