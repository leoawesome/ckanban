import { fileKind } from "../../lib/attachText";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { PlusIcon, StarIcon } from "../../components/icons";
import { MateFace } from "../chatpage/TicketRows";
import { useSettled, type useShareIn } from "./useShareIn";

type Picker = NonNullable<ReturnType<typeof useShareIn>["picker"]>;

export function SharePicker({ picker: p }: { picker: Picker }) {
  const [confirm, setConfirm] = useState(false);
  const ready = useSettled(true);
  const off = p.busy || !ready || confirm;
  const tile = p.file && fileKind(p.file);
  return <>
    <Modal title={p.current ? "Move it to" : "Who is this for?"} className="share-picker" focusDialog
      onClose={() => { if (!p.busy) p.current ? p.close() : setConfirm(true); }}>
      <div className="share-scroll">
        <div className="share-summary">
          {tile && <span className={`file-tile ${tile.cls}`} aria-hidden>{tile.tile}</span>}
          <div className="share-preview">
            {p.names.map((name, i) => <strong key={i} dir="auto">{name}</strong>)}
            <span>{p.reselect ? "That chat is unavailable. Choose another place." : p.current ? "Your words go along" : "Nothing is sent until you press Send"}</span>
            {!!p.left.length && <div className="form-error">Left out: {p.left.join("; ")}</div>}
          </div>
        </div>
        <div className="share-grid">
          {p.chats.map(c => <button type="button" key={c.bot} aria-current={p.current === c.bot || undefined}
            disabled={off} onClick={() => void p.choose(c.bot)}>
            <span aria-hidden><MateFace who={c.bot} size={52} /></span>
            <span>{c.label}{c.main && <> <StarIcon size={12} aria-hidden /><span className="sr-only">, Main teammate</span></>}</span>
            {p.current === c.bot && <small>Here now</small>}
          </button>)}
          {p.hasBoard && <button type="button" disabled={off} onClick={() => void p.choose()}>
            <span className="share-plus"><PlusIcon size={20} aria-hidden /></span>New ticket
          </button>}
        </div>
      </div>
    </Modal>
    {confirm && <ConfirmDialog title="Throw away what you shared?" cancelPrimary cancelLabel="Keep choosing" confirmLabel="Throw away"
      confirmDisabled={!ready} onCancel={() => setConfirm(false)} onConfirm={p.discard}><p>It hasn’t gone to anyone yet.</p></ConfirmDialog>}
  </>;
}
