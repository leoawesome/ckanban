import { useState, type KeyboardEventHandler, type ReactNode } from "react";
import type { DrawerTab } from "../../app/keynav";
import { Modal } from "../../components/Modal";
import { CheckIcon, ChevronDownIcon } from "../../components/icons";

const names: Record<DrawerTab, string> = {
  chat: "Chat", family: "Tasks", huddle: "Huddle", changes: "Changes", outputs: "Outputs", usage: "Usage", ticket: "Ticket",
};

export function TicketViews({ tab, tabs, labels, onPick, onKeyDown }: {
  tab: DrawerTab; tabs: DrawerTab[]; labels: Record<DrawerTab, ReactNode>;
  onPick: (tab: DrawerTab) => void; onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="ticket-views" id="ticket-view" aria-haspopup="dialog" aria-expanded={open}
      aria-label={`${names[tab]}, switch ticket view`} onClick={() => setOpen(true)} onKeyDown={onKeyDown}>
      {names[tab]}<ChevronDownIcon size={14} aria-hidden />
    </button>
    {open && <Modal title="Ticket views" className="ticket-view-list" onClose={() => setOpen(false)}>
      {tabs.map((t) => (
        <button type="button" className="btn ghost" key={t} aria-current={t === tab ? "page" : undefined}
          onClick={() => { setOpen(false); onPick(t); }}>
          {labels[t]}{t === tab && <CheckIcon size={16} aria-hidden />}
        </button>
      ))}
    </Modal>}
  </>;
}
