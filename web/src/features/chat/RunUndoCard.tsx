import { useCallback, useEffect, useState } from "react";
import { api, onReconnect, subscribe, type RunUndo } from "../../lib/api";
import { Modal, ModalCancel } from "../../components/Modal";
import { FormError } from "../../components/formParts";
import { useUsdAsPlan } from "../../hooks/usePlanTotals";
import { confirmText, filesChanged, resultNote, runLength } from "./runUndoText";

/** File names shown before "Show all". */
const SHOWN = 6;

/**
 * The ticket's runs that edited a folder without version history in place (GET .../run-undo), loaded again when a run
 * ends (`endedAt` changes), after an undo from another tab (`run-undo` event) and after a reconnect. A few entries.
 */
export function useRunUndo(slug: string, id: string, endedAt: string | null | undefined): { runs: (RunUndo & { at: string })[]; set: (r: RunUndo) => void } {
  const [runs, setRuns] = useState<RunUndo[]>([]);
  const load = useCallback(() => {
    api.runUndoList(slug, id).then((r) => setRuns(r.runs), () => {});
  }, [slug, id]);
  useEffect(() => {
    load();
  }, [load, endedAt]);
  useEffect(() => {
    const off = subscribe((e) => {
      if (e.type === "run-undo" && e.profile === slug && e.id === id) load();
    });
    const offRe = onReconnect(load);
    return () => {
      off();
      offRe();
    };
  }, [slug, id, load]);
  const set = useCallback((r: RunUndo) => setRuns((rs) => rs.map((x) => (x.id === r.id ? r : x))), []);
  // Placed in the chat at the run's end; runs that changed nothing show no card.
  return { runs: runs.filter((r) => r.state !== "nothing" && r.endedAt).map((r) => ({ ...r, at: r.endedAt })), set };
}

/**
 * A run's end in the ticket chat when it edited a folder without version history in place: how long it took, its
 * share of the plan, the files it added, changed or deleted, and "Undo this run" (then "Redo", once). Plain words only.
 */
export function RunUndoCard({ slug, ticketId, run, onChange }: { slug: string; ticketId: string; run: RunUndo; onChange: (r: RunUndo) => void }) {
  const asPlan = useUsdAsPlan();
  const [asking, setAsking] = useState(false);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const redo = run.state === "undone";
  const files = run.files ?? [];
  const shown = all ? files : files.slice(0, SHOWN);
  const count = run.count ?? files.length;
  // Only the first 100 names are kept; the count is whole.
  const beyond = count - files.length;
  const plan = typeof run.costUsd === "number" ? asPlan(run.costUsd) : null;
  const note = resultNote(run);
  const can = run.state === "ready" || run.state === "undone";

  const act = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.runUndo(slug, ticketId, run.id, redo);
      onChange(r.run);
      setAsking(false);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (run.state === "unavailable") {
    return <div className="run-card run-card-quiet"><span className="run-card-title">Run finished</span> · {run.why ?? "This run can't be undone."}</div>;
  }
  return (
    <div className="run-card" role="group" aria-label={`Run ${run.run} finished`}>
      <div className="run-card-head">
        <div>
          <div className="run-card-title">Run finished</div>
          <div className="run-card-meta">
            {[runLength(run.durationMs), plan, filesChanged(run)].filter(Boolean).join(" · ")}
          </div>
        </div>
        {can && run.state === "ready" && <button type="button" className="btn run-card-btn" onClick={() => setAsking(true)}>Undo this run</button>}
        {can && redo && <button type="button" className="btn run-card-btn" onClick={() => setAsking(true)}>Redo</button>}
      </div>
      {files.length > 0 && (
        <ul className="run-card-files">
          {shown.map((f) => <li key={f.path}><span className="run-card-change">{f.change}</span><span className="run-card-path">{f.path}</span></li>)}
        </ul>
      )}
      {shown.length < files.length && (
        <button type="button" className="btn ghost small run-card-more" onClick={() => setAll(true)}>Show all {count}</button>
      )}
      {beyond > 0 && shown.length === files.length && <div className="run-card-meta">and {beyond} more</div>}
      {run.overlapped && can && (
        <div className="run-card-note warn">Another ticket was changing files in this folder at the same time, so this list may include its changes.</div>
      )}
      {note && (
        <div className={`run-card-note ${note.tone}`} role="status">
          {note.lead}
          {note.files.map((f, i) => <span key={f}>{i > 0 && ", "}<b>{f}</b></span>)}
          {note.rest}
        </div>
      )}
      {run.state === "expired" && <div className="run-card-meta">Too old to undo</div>}
      {asking && (
        <Modal title={redo ? "Redo this run?" : "Undo this run?"} onClose={() => !busy && setAsking(false)}>
          <div className="form run-card-form">
            <p>{confirmText(run, redo)}</p>
            <p className="muted small">If one of them changed again since then, it stays as it is now, and you'll see which.</p>
            <FormError>{err}</FormError>
            <div className="form-actions run-card-actions">
              <ModalCancel disabled={busy} className="btn" />
              <button type="button" className="btn primary" onClick={act} disabled={busy}>{busy ? "Working…" : redo ? "Redo run" : "Undo run"}</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
