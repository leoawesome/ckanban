import { createContext, forwardRef, useCallback, useContext, useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { KeyHint } from "./KeyHint";
import { ConfirmDialog } from "./ConfirmDialog";
import { CloseIcon } from "./icons";
import { ALERT_OPENS } from "../lib/alertOpens";
import { useFocusTrap, useLayer } from "../lib/layers";
import { hasWords } from "../lib/typedWords";
import { useBackdropClose, useCalmTouchFocus, useKeyboardFit, useSwipeClose } from "../lib/sheet";
import { useBackEntry } from "../app/backEntry";
import { usePhone } from "../hooks/usePhone";

/** On a page with its own Back step (Team, Memory), Back closes the dialog on top first, on a computer too. */
export const PageTakesBack = createContext(false);

/** Inside a Modal: close it the same way × and Esc do (asks first when the dialog has a `guard`). For Cancel buttons. */
const CloseCtx = createContext<() => void>(() => {});
export const useModalClose = () => useContext(CloseCtx);
/** A form's Cancel: closes like × does, so unsaved work is asked about the same way. */
export const ModalCancel = forwardRef<HTMLButtonElement, { label?: string; className?: string; disabled?: boolean }>(function ModalCancel({ label = "Cancel", className = "btn ghost", disabled }, ref) {
  const close = useModalClose();
  return <button type="button" ref={ref} className={className} onClick={close} disabled={disabled}>{label}</button>;
});

/** Forms inside a Modal report unsaved edits here; the Modal then asks before closing (as with `guard`). */
const DirtyCtx = createContext<((key: string, dirty: boolean) => void) | null>(null);
/** A form inside a Modal: while `dirty`, closing the dialog asks "Discard changes?" first. */
export function useFormDirty(dirty: boolean) {
  const report = useContext(DirtyCtx);
  const key = useId();
  useEffect(() => { report?.(key, dirty); }, [report, key, dirty]);
  useEffect(() => () => report?.(key, false), [report, key]);
}

function useDirtyForms() {
  const [dirtyForms, setDirtyForms] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((key: string, dirty: boolean) => setDirtyForms((s) => {
    if (s.has(key) === dirty) return s;
    const next = new Set(s);
    if (dirty) next.add(key);
    else next.delete(key);
    return next;
  }), []);
  return { dirtyForms, report };
}

/** Share the dialog forms' draft tracking with a page whose shell handles navigation. */
export function PageForms({ onDirty, onClose, children }: {
  onDirty: (dirty: boolean) => void; onClose: () => void; children: ReactNode;
}) {
  const { dirtyForms, report } = useDirtyForms();
  useEffect(() => () => onDirty(false), [onDirty]);
  useEffect(() => onDirty(dirtyForms.size > 0), [onDirty, dirtyForms]);
  useLayer(onClose, { base: true, under: true });
  return <CloseCtx.Provider value={onClose}><DirtyCtx.Provider value={report}>{children}</DirtyCtx.Provider></CloseCtx.Provider>;
}

/** The open windows, each saying whether it holds work that isn't saved. */
const openWindows = new Set<() => boolean>();

/**
 * A tapped alert opens its page under the windows, so they close first (on a phone openAlert then waits for their Back
 * steps).
 * With unsaved work in any of them all stay: the one on top may stand in another (a settings page's form), and the page
 * would stay covered anyway. Work is a guard, an edited form, or words typed here in a field without either (a search
 * isn't work; `data-saved` on a field says what the board has).
 */
function useAlertClose(on: boolean, guarded: boolean, onClose: () => void) {
  const typed = useRef(new Set<Element>());
  const now = useRef({ guarded, onClose });
  now.current = { guarded, onClose };
  useEffect(() => {
    if (!on) return;
    const unsaved = () => now.current.guarded
      || [...typed.current].some((el) => el.isConnected && !el.matches("[type=search], [role=combobox], [role=searchbox]") && hasWords(el));
    // At once: the alert's page opens right after.
    const alert = () => { if (![...openWindows].some((busy) => busy())) flushSync(() => now.current.onClose()); };
    openWindows.add(unsaved);
    window.addEventListener(ALERT_OPENS, alert);
    return () => {
      openWindows.delete(unsaved);
      window.removeEventListener(ALERT_OPENS, alert);
    };
  }, [on]);
  return (e: FormEvent) => { typed.current.add(e.target as Element); };
}

/**
 * Dialog with focus trap and Esc (topmost layer only). `guard` = there is typed work to lose:
 * Esc, the × and clicking outside ask before closing.
 * On a phone it is a bottom sheet (sheet.ts): grab handle, swipe down to close, sized to what the keyboard leaves,
 * and it doesn't open the keyboard by itself unless it has a single field. The phone's Back gesture closes it (backEntry.ts).
 */
export function Modal({ dirtyRef, title, hideTitle, subtitle, onClose, children, wide, guard, guardKind = "draft", focusDialog, onKeys, className, bare, lead, beforeClose, action, ownAlert }: {
  /** Lets board navigation consult the same guard as Close. */
  dirtyRef?: React.Ref<boolean>;
  title: string;
  /** Keep the title bar's buttons but not its words: `title` stays the dialog's name for screen readers. */
  hideTitle?: boolean;
  /** A muted line under the title (e.g. Board settings: the board's name and folder). */
  subtitle?: ReactNode;
  /** Shown at the title bar's right instead of the × (e.g. a Done button that closes it). */
  action?: ReactNode;
  /** Before the title: the back arrow of a window that stands on another one. */
  lead?: ReactNode;
  beforeClose?: ReactNode;
  /** This window answers to a tapped alert itself (`ALERT_OPENS`): New ticket, "Since you left". */
  ownAlert?: boolean;
  /** Extra class on the dialog box. */
  className?: string;
  /** No title bar (the content draws its own, e.g. a phone screen with a back arrow); `title` stays its accessible name. */
  bare?: boolean;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  guard?: boolean;
  /** What `guard` protects: a typed draft ("Discard draft?") or edited settings ("Discard changes?"). */
  guardKind?: "draft" | "changes";
  /** Focus the dialog itself, not its first field (so a stray key can't edit a saved value). */
  focusDialog?: boolean;
  /**
   * Keys anywhere in this dialog (its fields, its frame, its × button), but not in a dialog opened on top of it.
   * For ⌘ combos that must never reach the browser (⌘S save page, ⌘D bookmark).
   */
  onKeys?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const id = useId();
  const pageBack = useContext(PageTakesBack);
  const box = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  const { dirtyForms, report } = useDirtyForms();
  const guarded = guard || dirtyForms.size > 0;
  useImperativeHandle(dirtyRef, () => guarded, [guarded]);
  const kind = guard ? guardKind : "changes";
  // Saved or sent while the question stood open: nothing is left to lose, so nothing is left to ask.
  useEffect(() => { if (!guarded) setAsking(false); }, [guarded]);
  const tryClose = () => (guarded ? setAsking(true) : onClose());
  useLayer(tryClose);
  const phone = usePhone();
  useBackEntry(phone || pageBack, tryClose);
  const onTyped = useAlertClose(!ownAlert, guarded, onClose);
  useFocusTrap(box, focusDialog);
  useCalmTouchFocus(box);
  useKeyboardFit(overlay, box);
  const backdrop = useBackdropClose(tryClose);
  const swipe = useSwipeClose(box, tryClose);
  return (
    <div ref={overlay} className="overlay modal-overlay" {...backdrop}>
      <div ref={box} className={`modal ${wide ? "wide" : ""} ${className ?? ""}`} role="dialog" aria-modal="true"
        aria-labelledby={bare ? undefined : id} aria-label={bare ? title : undefined} tabIndex={-1} onInput={onTyped}
        onKeyDown={onKeys && ((e) => { if ((e.target as HTMLElement).closest(".modal") === e.currentTarget) onKeys(e); })}>
        {!bare && <div className="modal-grip" aria-hidden {...swipe} />}
        {!bare && (
          <header className="modal-head" {...swipe}>
            {lead}
            {subtitle ? <div className="modal-title"><h3 id={id}>{title}</h3><div className="modal-sub">{subtitle}</div></div> : <h3 id={id} className={hideTitle ? "sr-only" : undefined}>{title}</h3>}
            {beforeClose}
            {action ?? <button className="icon-btn" onClick={tryClose} aria-label="Close" title="Close (Esc)"><CloseIcon /><KeyHint keys="Esc" /></button>}
          </header>
        )}
        <CloseCtx.Provider value={tryClose}><DirtyCtx.Provider value={report}>{children}</DirtyCtx.Provider></CloseCtx.Provider>
      </div>
      {asking && (
        <ConfirmDialog title={kind === "changes" ? "Discard changes?" : "Discard draft?"} confirmLabel="Discard" backEntry={false} onCancel={() => setAsking(false)} onConfirm={onClose}>
          <p>{kind === "changes" ? "Your changes here aren't saved yet." : "What you typed here will be lost."}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
