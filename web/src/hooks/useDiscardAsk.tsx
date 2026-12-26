import { useState } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog";

/**
 * "Discard changes?" before leaving a form with unsaved edits (switching items, the phone back arrow).
 * `leave(fn)` runs fn at once when nothing is unsaved, else asks first; render `dialog`. `stays` runs when they cancel.
 */
export function useDiscardAsk(dirty: boolean) {
  const [pending, setPending] = useState<{ go: () => void; stays?: () => void } | null>(null);
  const leave = (go: () => void, stays?: () => void) => (dirty ? setPending({ go, stays }) : go());
  const dialog = pending && (
    <ConfirmDialog title="Discard changes?" confirmLabel="Discard" backEntry={false} onCancel={() => { setPending(null); pending.stays?.(); }}
      onConfirm={() => { setPending(null); pending.go(); }}>
      <p>Your changes here aren't saved yet.</p>
    </ConfirmDialog>
  );
  return { leave, dialog };
}
