import { useEffect, useRef, useState } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Modal, useModalClose } from "../../components/Modal";
import type { RecapRow } from "../../lib/api";
import { elapsed, fullTime, plainPreview } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { groupRows, manyBoards, moreCount, needsAction, recapSubtitle } from "./recap";
import type { RecapShown } from "./useRecap";

/**
 * "Since you left": what changed on every board while this device was away, in three groups (Needs you, Finished,
 * Still working), each row opening its ticket. A centred dialog on a computer, Modal's bottom sheet on a phone.
 */
export function RecapDialog({ shown, onOpen, onClose }: { shown: RecapShown; onOpen: (r: RecapRow) => void; onClose: () => void }) {
  const { answer, awayMs } = shown;
  const body = useRef<HTMLDivElement>(null);
  const bookmark = useRef<{ row: RecapRow; top: number } | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    if (away || !bookmark.current || !body.current) return;
    body.current.scrollTop = bookmark.current.top;
    // Let the phone sheet finish its initial focus first.
    const row = body.current.querySelector<HTMLButtonElement>("[data-return]");
    queueMicrotask(() => row?.focus({ preventScroll: true }));
  }, [away]);

  // Remove the dialog and its phone Back entry before opening the drawer. A hidden
  // overlay would still block ticket shortcuts. Only return to the original page.
  useEffect(() => {
    if (!away) return;
    const from = location.hash;
    const moved = () => {
      if (history.state?.ckRecap) return;
      if (location.hash === from) setAway(false);
      else onClose();
    };
    window.addEventListener("hashchange", moved);
    let cancelled = false;
    afterBackSteps(() => {
      if (cancelled || !bookmark.current) return;
      onOpen(bookmark.current.row);
      // Back between entries with the same URL fires only popstate.
      if (location.hash === from) window.addEventListener("popstate", moved);
    });
    return () => {
      cancelled = true;
      window.removeEventListener("popstate", moved);
      window.removeEventListener("hashchange", moved);
    };
  }, [away]);

  if (away) return null;
  const visit = (row: RecapRow) => {
    bookmark.current = { row, top: body.current?.scrollTop ?? 0 };
    setAway(true);
  };
  const groups = groupRows(answer.tickets);
  const tags = manyBoards(answer.tickets);
  const more = moreCount(answer);
  return (
    <Modal title="Since you left" onClose={onClose} className="recap-modal" focusDialog>
      <p className="recap-sub">{recapSubtitle(answer, awayMs)}</p>
      <div className="recap-body" ref={body}>
        {groups.map((g) => (
          <section key={g.group} className="recap-group" aria-label={`${g.label}: ${answer.counts[g.group]}`}>
            <h4 className="recap-head">
              <span className={`recap-dot ${g.group}`} aria-hidden />
              {g.label}
              <span className="recap-count">{answer.counts[g.group]}</span>
            </h4>
            <ul className="recap-list">
              {g.rows.map((r) => <li key={`${r.profile}/${r.id}`}><Row r={r} tag={tags} onOpen={visit} returning={bookmark.current?.row === r} /></li>)}
            </ul>
          </section>
        ))}
        {more > 0 && <p className="recap-more">and {more} more</p>}
      </div>
      <Foot />
    </Modal>
  );
}

function Foot() {
  const close = useModalClose();
  return (
    <div className="recap-foot">
      <button type="button" className="btn" onClick={close}>Got it</button>
    </div>
  );
}

function Row({ r, tag, onOpen, returning }: { returning: boolean; r: RecapRow; tag: boolean; onOpen: (r: RecapRow) => void }) {
  const now = useNow(r.group === "working");
  const line = plainPreview(r.line, 200);
  return (
    <button type="button" className="recap-row" data-return={returning || undefined} onClick={() => onOpen(r)}>
      <span className="recap-main">
        <span className="recap-title">
          {tag && <span className="recap-board">{r.profileName}</span>}
          {r.title}
        </span>
        {line && <span className={`recap-line${r.attention && ["failed", "blocked"].includes(r.attention.kind) ? " bad" : ""}`} title={r.line}>{r.via ? `${r.via.title}: ${line}` : line}</span>}
      </span>
      <span className="recap-end">
        {r.group === "needs" ? <span className="btn small primary">{needsAction(r)}</span>
          : r.group === "finished" ? <span className="btn small ghost">Open</span>
          : r.at ? <time className="recap-time" dateTime={r.at} title={`Started ${fullTime(r.at)}`}>{elapsed(r.at, now)}</time> : null}
      </span>
    </button>
  );
}
