import { useEffect, useRef, useState, type RefObject } from "react";
import { useLayer } from "../../lib/layers";
import { filesLine, laterLine, noFilesLine, staysLine, type Change, type Stays } from "./rewindText";

export type RewindPreview = { blocked: string | null; files: Change[] | null; filesReason: "no-history" | "no-snapshot" | "quick-chat" | null; stays?: Stays };

/**
 * Moves the chat just enough to show the whole question once it is `ready`; not at all when it already fits. One turn
 * later, since the chat at its end first follows the taller content to the bottom, which can hide the question's top.
 */
export function useWholeInView(panel: RefObject<HTMLElement>, ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => { panel.current?.scrollIntoView({ block: "nearest" }); });
    return () => clearTimeout(t);
  }, [ready]);
}

/**
 * Rewind's inline confirmation under one of the user's messages (its button is in the message's row, MessageActions.tsx):
 * says what goes away. Going back cuts the chat before the message and, when asked, puts the project files back.
 */
export function RewindConfirm({ later, task, preview: load, apply, onClose, onError }: {
  /** Messages after this one that would be removed. */
  later: number;
  /** A task: its work goes into its main ticket's copy, not the project folder. */
  task?: boolean;
  preview: () => Promise<RewindPreview>;
  /** Does the rewind (files: put the files back too); the caller closes this and handles the result. */
  apply: (files: boolean) => Promise<void>;
  onClose: () => void;
  onError: (m: string) => void;
}) {
  const [preview, setPreview] = useState<RewindPreview | null>(null);
  const [busy, setBusy] = useState(false);

  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayer(() => { if (!busy) onClose(); }, { skipInInputs: true, escapeOnly: true });

  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    let live = true;
    load().then((p) => live && setPreview(p), (e) => live && setError(e?.message || "Please try again."));
    return () => {
      live = false;
    };
  }, [attempt]);

  // The answer makes the question taller than what was shown while checking: keep all of it on the screen.
  useWholeInView(panel, !!preview || error !== null);

  const retry = () => {
    setPreview(null);
    setError(null);
    setAttempt(n => n + 1);
  };

  const ready = preview?.blocked === null;

  const unavailable = error !== null || (preview !== null && !ready);
  const go = async (files: boolean) => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await apply(files);
    } catch (e: any) {
      onError(e.message);
      setBusy(false);
    }
  };

  const canFiles = !!preview?.files?.length;
  const stays = canFiles ? staysLine(preview?.stays, { task }) : null;
  return (
    <div ref={panel} tabIndex={-1} className="rewind-confirm" role="group" aria-label="Rewind">
      <div role="status">
        {ready ? (
          <>
            <b>Go back to before this message?</b>
            <ul>
              <li>{laterLine(later)}</li>
              <li>{preview.files ? filesLine(preview.files) : noFilesLine(preview.filesReason)}</li>
              {stays && <li>{stays}</li>}
            </ul>
            {canFiles && <div className="rewind-warn">Files you edited yourself since then are also reset.</div>}
          </>
        ) : unavailable ? (
          <>
            <b>{error ? "Couldn’t check Rewind" : "Rewind is unavailable"}</b>
            <p>{error || preview?.blocked}</p>
          </>
        ) : <p>Checking what would change…</p>}
      </div>
      <div className="rewind-actions">
        {ready ? (
          <>
            <button type="button" className="btn small primary" disabled={busy} onClick={() => go(canFiles)}>
              {canFiles ? "Rewind chat and files" : "Rewind chat"}
            </button>
            {canFiles && <button type="button" className="btn small" disabled={busy} onClick={() => go(false)}>Chat only</button>}
          </>
        ) : unavailable && <button type="button" className="btn small" onClick={retry}>Retry</button>}
        <button type="button" className="btn small" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
