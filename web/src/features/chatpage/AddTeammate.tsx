import { useState } from "react";
import { LoadState } from "../../components/formParts";
import { PlusIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { useTeammates } from "../../hooks/useTeammates";
import { api } from "../../lib/api";
import { afterBackSteps } from "../../app/backEntry";
import { BotEditor } from "../team/BotProfile";
import { MateFace } from "./TicketRows";
import type { ChatPageData } from "./useChatPage";

/** The + beside the teammates: one that isn't in the list yet, or a new one. The user then tells it its job in the chat. */
export function AddTeammate({ page, onAdded, onClose }: { page: ChatPageData; onAdded: (bot: string) => void; onClose: () => void }) {
  const home = page.state?.home ?? null;
  const { mates: list, error, reload } = useTeammates(home);
  const [making, setMaking] = useState(false);
  const [busy, setBusy] = useState(false);
  const here = new Set(page.state?.chats.map((c) => c.bot));
  const others = list?.teammates.filter((m) => m.botId && !here.has(m.botId)) ?? [];
  const add = async (bot: string) => {
    if (busy) return;
    setBusy(true);
    try {
      page.put(await api.listPageChat(bot, true));
      onClose();
      afterBackSteps(() => onAdded(bot));
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
      setBusy(false);
    }
  };
  if (making && home) return <BotEditor slug={home} ais={null} onClose={onClose} saved={(id) => void add(id)} />;
  return (
    <Modal title="Add a teammate" subtitle="It gets a chat of its own here" onClose={onClose} focusDialog>
      <div className="chatp-add">
        {!list && <LoadState error={error} onRetry={() => void reload()} />}
        {others.map((m) => (
          <button key={m.botId} type="button" className="menu-item" disabled={busy} onClick={() => void add(m.botId!)}>
            <MateFace who={m.botId!} size={32} />
            <span className="chatp-add-text"><b>{m.label}</b><small>{m.does || `@${m.handle}`}</small></span>
          </button>
        ))}
        {list && !others.length && <p className="muted">All your teammates are here already.</p>}
        <button type="button" className="menu-item" disabled={busy || !home} onClick={() => setMaking(true)}>
          <span className="chatp-add-new" aria-hidden><PlusIcon size={16} /></span>
          <span className="chatp-add-text"><b>New teammate</b><small>Pick a face and a name, then tell it its job in the chat</small></span>
        </button>
      </div>
    </Modal>
  );
}
