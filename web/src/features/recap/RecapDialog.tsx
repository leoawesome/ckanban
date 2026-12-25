import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { Modal, useModalClose } from "../../components/Modal";
import type { RecapRow } from "../../lib/api";
import { elapsed, fullTime, plainPreview, timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { FINISHED_FIRST, groupRows, manyBoards, moreCount, needsAction, recapSubtitle, returnRow, rowKey } from "./recap";
import type { RecapShown } from "./useRecap";

/** Back from a ticket: how long the window waits for its new list before it comes with the old one. */
const REFRESH_WAIT_MS = 400;

/** How far down the list a row starts. Both offsets count from the same box, which is another one while the sheet slides in. */
const below = (row: HTMLElement, list: HTMLElement) => row.offsetTop - list.offsetTop;

/**
 * "Since you left": what changed on every board while this device was away, in three groups (Needs you, Still working,
 * Finished), each row opening its ticket. A centred dialog on a computer, Modal's bottom sheet on a phone.
 * Back from a ticket it loads its list again (`onRefresh`, false when nothing worth showing is left) and returns to the
 * same row, or to the next one when that row has left its group.
 */
export function RecapDialog({ shown, onOpen, onRefresh, onClose }: {
  shown: RecapShown; onOpen: (r: RecapRow) => void; onRefresh: () => Promise<boolean>; onClose: () => void;
}) {
  const { answer, awayMs } = shown;
  const body = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const [allFinished, setAllFinished] = useState(false);
  const [toSixth, setToSixth] = useState(false);
  const groups = groupRows(answer.tickets).map((g) => (g.group === "finished" && !allFinished ? { ...g, folded: g.rows.length > FINISHED_FIRST, rows: g.rows.slice(0, FINISHED_FIRST) } : { ...g, folded: false }));
  const rows = groups.flatMap((g) => g.rows);
  // The row opened last, the rows as they were then, and how far down the window it stood. Used until the user moves on.
  const bookmark = useRef<{ row: RecapRow; rows: RecapRow[]; y: number } | null>(null);
  const target = bookmark.current && returnRow(bookmark.current.rows, bookmark.current.row, rows);
  // Also when the new list comes after the window: the row stays where it is on the screen.
  useLayoutEffect(() => {
    const mark = bookmark.current;
    const row = body.current?.querySelector<HTMLButtonElement>("[data-return]");
    if (away || !mark || !row) return;
    body.current!.scrollTop = below(row, body.current!) - mark.y;
  }, [away, answer]);
  useEffect(() => {
    if (away || !bookmark.current) return;
    const row = body.current?.querySelector<HTMLButtonElement>("[data-return]");
    // Let the phone sheet finish its initial focus first.
    queueMicrotask(() => row?.focus({ preventScroll: true }));
  }, [away, answer]);
  const moveOn = () => { if (!away) bookmark.current = null; };
  // "Show more" is gone once tapped: the keyboard goes on at the first row it added.
  useEffect(() => {
    if (!toSixth) return;
    setToSixth(false);
    body.current?.querySelectorAll<HTMLButtonElement>(".recap-group.finished .recap-row")[FINISHED_FIRST]?.focus({ preventScroll: true });
  }, [toSixth]);

  // Remove the dialog and its phone Back entry before opening the drawer. A hidden
  // overlay would still block ticket shortcuts. Only return to the original page.
  useEffect(() => {
    if (!away) return;
    const from = location.hash;
    let cancelled = false;
    let back = false;
    let wait: ReturnType<typeof setTimeout> | undefined;
    const show = () => { if (!cancelled) setAway(false); };
    const moved = () => {
      if (history.state?.ckRecap) return;
      if (location.hash !== from) return onClose();
      if (back) return;
      back = true;
      wait = setTimeout(show, REFRESH_WAIT_MS);
      onRefresh().then((news) => { if (news) show(); else if (!cancelled) onClose(); }, show);
    };
    window.addEventListener("hashchange", moved);
    afterBackSteps(() => {
      if (cancelled || !bookmark.current) return;
      onOpen(bookmark.current.row);
      // Back between entries with the same URL fires only popstate.
      if (location.hash === from) window.addEventListener("popstate", moved);
    });
    return () => {
      cancelled = true;
      clearTimeout(wait);
      window.removeEventListener("popstate", moved);
      window.removeEventListener("hashchange", moved);
    };
  }, [away]);

  if (away) return null;
  const visit = (row: RecapRow, el: HTMLElement) => {
    bookmark.current = { row, rows, y: below(el, body.current!) - body.current!.scrollTop };
    setAway(true);
  };
  const tags = manyBoards(answer.tickets);
  const more = moreCount(answer);
  return (
    <Modal ownAlert title="Since you left" onClose={onClose} className="recap-modal" focusDialog>
      <p className="recap-sub">{recapSubtitle(answer, awayMs)}</p>
      <div className="recap-body" ref={body} onPointerDown={moveOn} onWheel={moveOn} onKeyDown={moveOn}>
        {groups.map((g) => (
          <section key={g.group} className={`recap-group ${g.group}`} aria-label={`${g.label}: ${answer.counts[g.group]}`}>
            <h4 className="recap-head">
              <span className={`recap-dot ${g.group}`} aria-hidden />
              {g.label}
              <span className="recap-count">{answer.counts[g.group]}</span>
            </h4>
            <ul className="recap-list">
              {g.rows.map((r) => <li key={rowKey(r)}><Row r={r} tag={tags} onOpen={visit} returning={target === r} /></li>)}
            </ul>
            {g.folded && <button type="button" className="show-more-row" onClick={() => { setAllFinished(true); setToSixth(true); }}>Show more</button>}
            {g.group === "finished" && !g.folded && more > 0 && <p className="recap-more">and {more} more in Done</p>}
          </section>
        ))}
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

function Row({ r, tag, onOpen, returning }: { returning: boolean; r: RecapRow; tag: boolean; onOpen: (r: RecapRow, el: HTMLElement) => void }) {
  const now = useNow(r.group !== "finished");
  const said = plainPreview(r.line, 200);
  const line = r.via && said ? `${r.via.title}: ${said}` : said;
  // How long it has waited: "Shall I send it on Tuesday?" may be days old.
  const since = r.group === "needs" && r.attention?.since;
  return (
    <button type="button" className="recap-row" data-return={returning || undefined} onClick={(e) => onOpen(r, e.currentTarget)}>
      <span className="recap-main">
        <span className="recap-title">
          {tag && <span className="recap-board">{r.profileName}</span>}
          {r.title}
        </span>
        {(line || since) && <span className={`recap-line${r.attention && ["failed", "blocked"].includes(r.attention.kind) ? " bad" : ""}`} title={r.line}>{[since && timeAgo(since), line].filter(Boolean).join(" · ")}</span>}
      </span>
      <span className="recap-end">
        {r.group === "needs" ? <span className="btn small primary">{needsAction(r)}</span>
          : r.group === "finished" ? <span className="btn small ghost">Open</span>
          : r.at ? <time className="recap-time" dateTime={r.at} title={`Started ${fullTime(r.at)}`}>{elapsed(r.at, now)}</time> : null}
      </span>
    </button>
  );
}
