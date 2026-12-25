// One day of Dreaming: its changes grouped by board, each with the old and new words and Undo or Redo, the tickets it
// made, and two closed groups, what it noticed and what the reviewers turned down.
import { Fragment, useState, type ReactNode } from "react";
import { api, type DreamBoard, type DreamChange, type DreamDay } from "../../lib/api";
import { FormError } from "../../components/formParts";
import { BoardIcon, ChevronRightIcon, GlobeIcon, PenIcon, TicketIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { hashFor } from "../../app/hash";
import { changeAbout, changeWords, noticedText, ticketLine } from "./dreamText";

type Open = (board: string, ticket: string) => void;

/** `only`: the one board to show (a DreamBoard's key), null for all. The others stay mounted, so their folds stay open. */
export function DreamBoards({ day, only, onChanged, onOpenTicket }: { day: DreamDay; only: string | null; onChanged: (c: DreamChange) => void; onOpenTicket: Open }) {
  return <>
    {day.boards.map((b) => (
      <section key={boardKey(b)} hidden={only !== null && boardKey(b) !== only} aria-label={b.name}>
        <h2 className="drm-board">
          <span className={`drm-ico${b.slug ? "" : " all"}`} aria-hidden>{b.slug ? <BoardIcon size={16} /> : <GlobeIcon size={16} />}</span>
          <span>{b.name} {b.shared && <span className="tp-muted">shared with colleagues</span>}</span>
        </h2>
        <div className="tp-box">
          {b.changes.map((c) => <Change key={c.id} c={c} onChanged={onChanged} onOpenTicket={onOpenTicket} />)}
          {b.tickets.map((t) => (
            <div key={t.ticketId} className="drm-row">
              <div className="tp-grow">
                <span className="drm-kind"><TicketIcon size={14} aria-hidden /> New ticket</span>
                <p>{t.title}</p>
                <p className="drm-why">{ticketLine(t)}</p>
              </div>
              {t.status && <button type="button" className="btn" aria-label={`Open: ${t.title}`} onClick={() => onOpenTicket(t.slug, t.ticketId)}>Open</button>}
            </div>
          ))}
          <Group name="Noticed" rows={b.noticed.map((n) => <p key={n.id} className="drm-row">{noticedText(n)}</p>)} />
          <Group name="Turned down by the reviewers" rows={b.turnedDown.map((n) => (
            <div key={n.id} className="drm-row"><div className="tp-grow">
              <p>{n.title}</p>
              <p className="drm-why">{n.by === "board" && "The board’s own check: "}{n.why}</p>
            </div></div>
          ))} />
        </div>
      </section>
    ))}
    {/* Not after a night that stopped (nobody knows what those boards had) or didn't start an AI (the line under the date says it). */}
    {only === null && day.state !== "failed" && day.state !== "idle" && day.quietBoards > 0 && <p className={`drm-why${day.boards.length ? "" : " drm-mid"}`}>{day.boards.length ? `${day.quietBoards} other ${day.quietBoards === 1 ? "board" : "boards"}` : `${day.quietBoards} ${day.quietBoards === 1 ? "board" : "boards"}`} had nothing new.</p>}
  </>;
}

export const boardKey = (b: Pick<DreamBoard, "slug">): string => b.slug ?? "";

function Group({ name, rows }: { name: string; rows: ReactNode[] }) {
  if (!rows.length) return null;
  return (
    <details className="drm-group">
      <summary><span>{name} <span className="tp-muted">{rows.length}</span></span><ChevronRightIcon size={16} aria-hidden /></summary>
      {rows}
    </details>
  );
}

function Change({ c, onChanged, onOpenTicket }: { c: DreamChange; onChanged: (c: DreamChange) => void; onOpenTicket: Open }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const back = !c.undoneAt;
  // The row changes only once the board did it: a refused Undo leaves everything as it is and says why, here: a
  // toast would cover the arrows on a phone.
  const flip = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onChanged(await api.undoDream(c.id, !back));
      toast(back ? "Taken back" : "Put in again");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const words = changeWords(c);
  return (
    <div className={`drm-row${back ? "" : " undone"}`}>
      <div className="tp-grow">
        <span className="drm-kind"><PenIcon size={14} aria-hidden /> {changeAbout(c)}{!back && ", taken back"}</span>
        <p className="drm-t">{c.title}</p>
        <p className="drm-why"><Sources list={c.sources} onOpenTicket={onOpenTicket} />{c.why}</p>
        {words && (
          <details className="drm-diff">
            <summary><ChevronRightIcon size={14} aria-hidden /> {words.name}</summary>
            {words.before && <p className="drm-old">{words.after && <b>Before</b>}{words.before}</p>}
            {words.after && <p className="drm-new">{words.before && <b>After</b>}{words.after}</p>}
          </details>
        )}
        {!c.undo && c.stuck && <p className="drm-why">{back ? "Can’t be undone" : "Can’t be put in again"}: {c.stuck}</p>}
        <FormError>{error}</FormError>
      </div>
      {c.undo && <button type="button" className="btn" aria-disabled={busy || undefined} aria-label={`${back ? "Undo" : "Redo"}: ${c.title}`} onClick={() => void flip()}>{back ? "Undo" : "Redo"}</button>}
    </div>
  );
}

/** "From “A” and “B”. ": a ticket that is gone keeps its title, without the link. */
function Sources({ list, onOpenTicket }: { list: DreamChange["sources"]; onOpenTicket: Open }) {
  if (!list.length) return null;
  return <>From {list.map((s, i) => (
    <Fragment key={i}>
      {i > 0 && (i === list.length - 1 ? " and " : ", ")}
      {s.ticketId ? <a href={hashFor(s.slug, s.ticketId)} onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); onOpenTicket(s.slug, s.ticketId!); } }}>“{s.title}”</a> : `“${s.title}”`}
    </Fragment>
  ))}. </>;
}
