import { useState } from "react";
import { api, type ShapeCheck } from "../../lib/api";
import { usePhone } from "../../hooks/usePhone";
import { SHAPE_FILES_SHOWN, SHAPE_OK, linesText, shapeChangeMessage } from "./shapeText";

/**
 * A shape check in the ticket's chat (the board's `shapeChecks`, placed by time after the run's reply): the rough
 * version's files, how its data is laid out and its screenshots. While it waits (`waiting`), "Shape is right, finish
 * it" and a box for what to change send the user's answer as a chat message.
 */
export function ShapeCard({ slug, ticketId, item, waiting, onSend, onOpenOutput }: {
  slug: string;
  ticketId: string;
  item: ShapeCheck;
  waiting: boolean;
  onSend: (text: string) => void;
  /** Open a screenshot in the Outputs tab. */
  onOpenOutput?: (name: string) => void;
}) {
  const phone = usePhone();
  const [all, setAll] = useState(false);
  const [change, setChange] = useState("");
  const files = item.files ?? [];
  const shown = all ? files : files.slice(0, SHAPE_FILES_SHOWN);
  const count = files.length + (item.moreFiles ?? 0);
  const note = item.note?.trim();
  const shots = item.screenshots ?? [];
  const sendChange = () => {
    if (!change.trim()) return;
    onSend(shapeChangeMessage(change));
    setChange("");
  };
  return (
    <div className="run-card shape-card" role="group" aria-label="Shape check">
      <div>
        <div className="run-card-title">Shape check</div>
        <div className="run-card-meta">
          {waiting ? "Rough version ready. Check the direction before the details and tests." : "Rough version, answered below."}
        </div>
      </div>
      <div className="shape-section">
        <div className="shape-label">Files ({count})</div>
        {files.length === 0 ? (
          <div className="run-card-meta">No files changed yet.</div>
        ) : (
          <ul className="run-card-files">
            {shown.map((f) => (
              <li key={f.path}><span className="run-card-path">{f.path}</span><span className="shape-lines">{linesText(f.lines)}</span></li>
            ))}
          </ul>
        )}
        {shown.length < files.length && (
          <button type="button" className="btn ghost small run-card-more" onClick={() => setAll(true)}>Show all {files.length}</button>
        )}
        {(item.moreFiles ?? 0) > 0 && shown.length === files.length && <div className="run-card-meta">and {item.moreFiles} more</div>}
      </div>
      {note && (
        <div className="shape-section">
          <div className="shape-label">Data</div>
          <div className="shape-note">{note}</div>
        </div>
      )}
      {shots.length > 0 && (
        <div className="shape-shots">
          {shots.map((s) => (
            <button key={s} type="button" className="shape-shot" onClick={() => onOpenOutput?.(s)} disabled={!onOpenOutput} aria-label={`Open screenshot ${s}`}>
              <img src={api.outputUrl(slug, ticketId, s)} alt={`Screenshot ${s}`} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {waiting && (
        <div className="shape-acts">
          <button type="button" className="btn primary shape-btn" onClick={() => onSend(SHAPE_OK)}>Shape is right, finish it</button>
          <form className="shape-change" onSubmit={(e) => { e.preventDefault(); sendChange(); }}>
            <label className="sr-only" htmlFor={`shape-change-${item.at}`}>What should change?</label>
            <textarea id={`shape-change-${item.at}`} rows={1} placeholder="What should change?" value={change}
              onChange={(e) => setChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !phone) { e.preventDefault(); sendChange(); } }} />
            <button type="submit" className="btn shape-btn" disabled={!change.trim()}>Send</button>
          </form>
        </div>
      )}
    </div>
  );
}
