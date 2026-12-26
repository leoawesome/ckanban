import { useRef, type KeyboardEvent } from "react";
import { EmptySeat } from "../desk/DeskFace";
import { AvatarFace, useAvatar } from "../avatar/AvatarFace";
import { LoadNotice, ShowMore, usePaged } from "../helper/Inbox";
import { focusStop, stepStop } from "../helper/inboxStops";
import { noteOwnAction } from "../helper/sounds";
import { maySetDone } from "../share/store";
import { doneOnBoard } from "../../app/useInboxActions";
import { LoadState } from "../../components/formParts";
import { useSafeClear } from "../../hooks/useSafeClear";
import type { PageTicket } from "../../lib/api";
import { GROUPS, groupOf, STATE_WORDS, type GroupId } from "./ticketWords";
import { keyOf, type AllTickets } from "./useAllTickets";

/** The server sends at most this many done ones (DONE_MAX in tickets.rs). */
const DONE_MAX = 60;

/** What a click on a row or its button wants: `answer` puts the keyboard in the ticket's form or message box. */
export type OpenRow = (t: PageTicket, answer: boolean) => void;

function Face({ who }: { who: string }) {
  return <AvatarFace look={useAvatar(who)} size={28} />;
}

function Row({ t, leaving, onOpen, onDone }: { t: PageTicket; leaving: boolean; onOpen: OpenRow; onDone: (t: PageTicket) => void }) {
  return (
    <li className={`chatp-row${leaving ? " leaving" : ""}`}>
      <div className="chatp-row-in">
        <button type="button" className="chatp-go" data-ticket={keyOf(t)} onClick={() => onOpen(t, false)}>
          {t.who ? <Face who={t.who} /> : <EmptySeat size={28} />}
          <span className="chatp-words">
            <span className="chatp-title">{t.title}</span>
            {t.ask && <span className="chatp-ask">{t.ask}</span>}
            <span className="chatp-meta">{t.boardName} · <span className={`chatp-state is-${t.state}`}>{STATE_WORDS[t.state]}</span></span>
          </span>
        </button>
        {t.state === "asks" && <button type="button" className="btn primary chatp-act" aria-label={`Answer: ${t.title}`} onClick={() => onOpen(t, true)}>Answer</button>}
        {t.state === "check" && <button type="button" className="btn chatp-act" aria-label={`Mark done: ${t.title}`} onClick={() => onDone(t)}>Mark done</button>}
      </div>
    </li>
  );
}

/**
 * Every board's tickets in their groups: the right side on a computer, the sheet on a phone. A group shows 30 rows, then
 * 30 more for each "Show more". ↑↓, Home and End go through the rows, Enter opens one, d marks one done as in the Inbox.
 */
export function TicketList({ all, onOpen }: { all: AllTickets; onOpen: OpenRow }) {
  const { page, more } = usePaged();
  const { clear, busy, leaving } = useSafeClear();
  const box = useRef<HTMLDivElement>(null);
  const stops = () => [...(box.current?.querySelectorAll<HTMLButtonElement>(".chatp-go, .show-more-row") ?? [])];
  const at = () => {
    const el = document.activeElement;
    const row = el?.closest(".chatp-row")?.querySelector(".chatp-go") ?? el;
    return stops().indexOf(row as HTMLButtonElement);
  };
  const finish = async (t: PageTicket) => {
    // Done ends sharing: asked before the row leaves.
    if (busy() || !(await maySetDone(t.board, t.id))) return;
    const i = at();
    clear(keyOf(t), () => {
      noteOwnAction(keyOf(t));
      // The keyboard goes on with the next row, before this one moves to Done today.
      if (i >= 0) (stops()[i + 1] ?? stops()[i - 1])?.focus();
      void all.finish(t, () => doneOnBoard({ id: t.id, profile: t.board, title: t.title ?? "" },
        // As an Inbox row: a run that started since keeps the ticket open.
        (now) => (now?.running && now.attention?.kind === "review" ? {} : { sawStatus: "review" }), all.reload));
    });
  };
  const open: OpenRow = (t, answer) => { if (!busy()) onOpen(t, answer); };
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const i = at();
    const to = stepStop(e.key, i);
    if (to !== null) {
      e.preventDefault();
      focusStop(stops(), to);
    } else if (e.key.toLowerCase() === "d" && i >= 0) {
      const t = all.tickets?.find((x) => keyOf(x) === stops()[i].dataset.ticket);
      if (t?.state !== "check") return;
      e.preventDefault();
      if (!e.repeat) void finish(t);
    }
  };

  if (!all.tickets) return <LoadState error={all.error} rows={6} onRetry={all.reload} />;
  const groups = new Map<GroupId, PageTicket[]>();
  for (const t of all.tickets) {
    const g = groupOf(t.state);
    if (g) groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  return (
    <div className="chatp-list" ref={box} onKeyDown={onKey}>
      {all.error && <LoadNotice retrying={false} onRetry={all.reload}>Couldn’t refresh tickets. Showing the last results.</LoadNotice>}
      {!groups.size && <p className="chatp-none">Nothing needs you, and nothing is running. A ticket you hand out shows here.</p>}
      {GROUPS.map(({ id, title }) => {
        const list = groups.get(id);
        if (!list) return null;
        const shown = page(id, list);
        return (
          <section key={id} aria-labelledby={`chatp-g-${id}`}>
            <h3 className={`chatp-group is-${id}`} id={`chatp-g-${id}`}><i aria-hidden />{title} <b>{id === "done" && list.length >= DONE_MAX ? `${DONE_MAX}+` : list.length}</b></h3>
            <ul>{shown.map((t) => <Row key={keyOf(t)} t={t} leaving={leaving(keyOf(t))} onOpen={open} onDone={(x) => void finish(x)} />)}</ul>
            <ShowMore total={list.length} shown={shown.length} onClick={(e) => {
              const i = stops().indexOf(e.currentTarget);
              more(id);
              requestAnimationFrame(() => focusStop(stops(), i));
            }} />
          </section>
        );
      })}
    </div>
  );
}
