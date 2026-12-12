// The ask before a hand-off to another AI (the settings picker, and the banner's and Paused row's Chrome/Connections
// warning). A Modal, so a phone gets the bottom sheet with full-width 44px buttons.
import { useState } from "react";
import { createPortal } from "react-dom";
import { Modal, ModalCancel } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { NotStarted } from "../../lib/api";

export function HandoffConfirm({ title, body, warn, confirm, onConfirm, onCancel }: {
  title: string; body: string;
  /** The Chrome/Connections line, when the ticket used them. */
  warn?: string | null;
  confirm: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } catch (e) {
      if (e instanceof NotStarted) return onCancel();
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  // On body: it may be opened from inside another sheet (Model and effort) and must sit on top of it.
  return createPortal(
    <Modal title={title} onClose={onCancel} className="handoff-confirm" focusDialog>
      <div className="handoff-confirm-body">
        <p>{body}</p>
        {warn && <p className="handoff-confirm-warn" role="note">{warn}</p>}
        <FormError>{err}</FormError>
        <div className="form-actions handoff-confirm-actions">
          <ModalCancel />
          <button type="button" className="btn primary" disabled={busy} onClick={() => void go()}>
            {busy ? "Handing off…" : confirm}
          </button>
        </div>
      </div>
    </Modal>,
    document.body,
  );
}
