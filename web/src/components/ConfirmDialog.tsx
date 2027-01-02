import { useId, useRef, useState, type ReactNode } from "react";
import { useFocusTrap, useLayer } from "../lib/layers";
import { useBackdropClose } from "../lib/sheet";
import { KeyHint } from "./KeyHint";
import { useBackAnswer, useBackEntry } from "../app/backEntry";
import { usePhone } from "../hooks/usePhone";
import { FormError } from "./formParts";
import { NotStarted } from "../lib/api";

export function ConfirmDialog({ title, children, confirmLabel, cancelLabel = "Cancel", cancelPrimary = false, busyLabel = "Working…", tone = "danger", onConfirm, onCancel, backEntry = true, confirmDisabled, className }: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** "Not now" in the start-anyway box. */
  cancelLabel?: string;
  /** The cancel button is the main one (filled, focused, Enter picks it) and the confirm button a plain one. */
  cancelPrimary?: boolean;
  busyLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
  /** On a phone, Back cancels it. Off for the "Discard draft?" a dialog asks on Back: it takes that dialog's Back. */
  backEntry?: boolean;
  /** The confirm button stays off (e.g. until the board name is typed). */
  confirmDisabled?: boolean;
  /** Extra class on the box. */
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useLayer(onCancel);
  const phone = usePhone();
  useBackEntry(phone && backEntry, onCancel);
  useBackAnswer(phone && !backEntry, onCancel);
  useFocusTrap(box);
  const backdrop = useBackdropClose(onCancel);

  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      await onConfirm();
    } catch (e: any) {
      // Not now in the daemon's start-anyway box on top: a quiet cancel, nothing changed and no error text.
      if (e instanceof NotStarted) return onCancel();
      setErr(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="overlay confirm-overlay" {...backdrop}>
      <div ref={box} className={`modal confirm${className ? ` ${className}` : ""}`} role="alertdialog" aria-modal="true" aria-labelledby={id}>
        <div className="confirm-body">
          <h3 id={id}>{title}</h3>
          <div className="confirm-text">{children}</div>
          <FormError>{err}</FormError>
        </div>
        <div className={`form-actions confirm-actions${cancelPrimary ? " cancel-main" : ""}`}>
          {/* A primary (non-destructive) confirm takes the focus, so Enter confirms (e.g. ⌘⇧Enter then Enter starts work). */}
          <button type="button" ref={cancelRef} className={`btn ${cancelPrimary ? "primary" : "ghost"}`} onClick={onCancel} autoFocus={cancelPrimary || tone !== "primary"}>
            {cancelLabel}<KeyHint keys="Esc" />
          </button>
          <button type="button" className={cancelPrimary ? "btn" : `btn ${tone}`} onClick={confirm} disabled={busy || confirmDisabled} autoFocus={!cancelPrimary && tone === "primary"}>
            {busy ? busyLabel : confirmLabel}{!cancelPrimary && tone === "primary" && <KeyHint keys="↵" />}
          </button>
        </div>
      </div>
    </div>
  );
}
