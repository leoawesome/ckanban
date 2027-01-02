import { memo, useLayoutEffect, useRef, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, ClockIcon, MoonIcon } from "../../components/icons";
import type { ActivityRow, WorkingItem } from "../../lib/api";
import { AI_NAMES, type ProviderId } from "../../lib/models";
import { MateFace } from "../chatpage/TicketRows";
import { heading, time, type Block, type HistoryList, type Line } from "./history";
import { MessageDetails, messageText } from "./Sent";

export interface Actions {
  onOpenTicket(board: string, id: string): void;
  onOpenChat(bot: string): void;
  onDream(date: string): void;
}
function name(who: ActivityRow["who"]) {
  if (who?.name) return "@" + who.name;
  return who?.ai ? AI_NAMES[who.ai as ProviderId] ?? who.ai : "";
}
const describe = (actor: string, action: string) => actor ? actor + " " + action : action[0].toUpperCase() + action.slice(1);
function Face({ who, dream, size }: { who: ActivityRow["who"]; dream?: boolean; size: number }) {
  const face = who?.bot || who?.ai || who?.name;
  return <span aria-hidden className="activity-face">{face ? <MateFace who={face} size={size} />
    : dream ? <MoonIcon size={size - 4} /> : <ClockIcon size={size - 4} />}</span>;
}
function elapsed(item: WorkingItem) {
  const mins = item.startedAt && Math.max(1, Math.floor((Date.now() - Date.parse(item.startedAt)) / 60000));
  return [item.state === "stuck" && "Stuck", mins && (mins < 60 ? mins + " min" : Math.floor(mins / 60) + " h " + mins % 60 + " min")].filter(Boolean).join(" · ");
}
export function Working({ list, ticket, retry, failed }: { list: HistoryList; ticket: Actions["onOpenTicket"]; retry(): void; failed: boolean }) {
  const [all, show] = useState(list.showAll);
  const items = list.working;
  return <>
    <h2>Working now{!!items?.length && " · " + items.length}</h2>
    <div className="activity-box">
      {failed && <div className="activity-work" role="alert">Current work could not be loaded. <button className="btn" onClick={retry}>Try again</button></div>}
      {!items && !failed && <div className="activity-work">Loading…</div>}
      {!failed && items?.length === 0 && <div className="activity-work muted">Nobody is working right now.</div>}
      {items?.slice(0, all ? items.length : 5).map((item, i) => {
        const Tag = item.id ? "button" : "div";
        return <Tag className="activity-work" key={item.profile + "/" + (item.id ?? i)} onClick={item.id ? () => ticket(item.profile, item.id!) : undefined}>
          <Face who={item.who} size={24} /><b>{item.title}</b>
          <small>{name(item.who) && name(item.who) + " · "}<span>{item.profileName} · </span>{elapsed(item)}</small>
          <i aria-hidden />
        </Tag>;
      })}
      {items && items.length > 5 && <button className="activity-work" aria-expanded={all} onClick={() => show(list.showAll = !all)}>{all ? "Show less" : "Show all"}</button>}
    </div>
  </>;
}

function action(r: ActivityRow) {
  const verb = {
    finished: "finished", failed: "could not finish", asked: "stopped to ask you", blocked: "was blocked",
    limit: "reached the usage limit", stopped: "was stopped", did: r.kinds.includes("scheduled") ? "ran a schedule" : "looked around", nothing: "found nothing to do",
    sent: "sent a message", learned: `learned ${r.learned} ${r.learned === 1 ? "thing" : "things"}`,
  }[r.outcome];
  const o = r.origin;
  const origin = !o ? "" : o.kind === "look" ? " · Look around" : " · Scheduled";
  return verb + (r.via ? (["finished", "failed"].includes(r.outcome) ? " a task" : " on a task") : "") + origin + (o?.name ? " (" + o.name + ")" : "");
}
function Entry({ line, list, actions, waiting }: { waiting: boolean; line: Line; list: HistoryList; actions: Actions }) {
  const { row: r, rounds, id } = line;
  const [open, setOpen] = useState(list.open.has(id));
  const toggle = () => {
    if (open) list.open.delete(id); else list.open.add(id);
    setOpen(!open);
  };
  const dream = r.kinds.includes("learned");
  const who = dream ? "Dreaming" : name(r.who);
  const face = who || r.who?.bot ? <Face who={r.who} dream={dream} size={28} /> : null;
  if (rounds) return <>
    <button className="activity-line quiet" aria-expanded={open} onClick={toggle}>
      {face}<span>{describe(who, r.kinds.includes("look") ? "looked around" : "checked")} {rounds.length} {rounds.length === 1 ? "time" : "times"}, nothing to do
        <small>{rounds.length > 1 && time(rounds.at(-1)!.at) + " to "}{time(r.at)}</small>
      </span>{open ? <ChevronUpIcon /> : <ChevronDownIcon />}
    </button>
    {open && <div className="activity-details">{rounds.map(x => <div key={x.key}>{time(x.at)} · {x.boardName && x.boardName + " · "}{x.title}{x.text && " · " + x.text}</div>)}</div>}
  </>;
  const to = r.open;
  const text = r.message ? messageText(r.message.where, r.message.text || r.text) : r.text;
  const expandable = to.to === "here" && !!(r.message || text);
  const Tag = to.to === "here" && !expandable ? "div" : "button";
  const need = waiting && to.to === "ticket" && (r.outcome === "asked" || r.outcome === "blocked");
  const title = <b>{r.message ? `To ${r.message.to}, ${r.message.where}` : r.title}</b>;
  return <>
    <Tag className="activity-line" aria-expanded={expandable ? open : undefined}
      onClick={Tag === "div" ? undefined : () => to.to === "ticket" ? actions.onOpenTicket(to.board, to.id) : to.to === "dreaming" ? actions.onDream(to.date) : toggle()}>
      {face}
      <span>
        <small><span><span className={need ? "activity-need" : r.outcome === "failed" ? "activity-bad" : undefined}>
          {need && <><b>Needs you</b> · </>}{describe(who, action(r))}</span>{r.boardName && " · " + r.boardName}</span>
          <time dateTime={r.at} title={new Date(r.at).toLocaleString()}>{time(r.at)}</time></small>
        {expandable ? <span className="activity-title">{title}{open ? <ChevronUpIcon /> : <ChevronDownIcon />}</span> : title}
        {r.via && <span>Task · {r.via.title}</span>}
        {text && <span className={open ? "activity-full" : "activity-summary"}>{text}</span>}
      </span>
    </Tag>
    {open && r.message && <div className="activity-details"><MessageDetails m={r.message} {...actions} /></div>}
  </>;
}

// Keep measured space for distant pages. Mount a block before it scrolls into view.
// The first and last date can continue across a page boundary.
export const Rows = memo(function Rows({ block, list, prev, next, actions, needsYou }: {
  needsYou: ReadonlySet<string>;
  block: Block; version: number; list: HistoryList; prev?: string; next?: string; today: string; actions: Actions;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, set] = useState(!block.height);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (!window.IntersectionObserver) return set(true);
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && el.contains(document.activeElement)) return;
      // On Back the visible rows must have their full expanded height before scrollTop is restored.
      if (entry.isIntersecting) delete block.height;
      else if (el.offsetHeight) block.height = el.offsetHeight;
      set(entry.isIntersecting);
    }, { rootMargin: "1000px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [block]);
  return <div ref={ref} style={visible ? undefined : { height: block.height }}>
    {visible && block.lines.map((line, i, lines) => {
      const first = line.date !== (lines[i - 1]?.date ?? prev);
      const last = line.date !== (lines[i + 1]?.date ?? next);
      return <div key={line.id}>
        {first && <h2>{heading(line.date)}</h2>}
        <div className={`activity-item${first ? " first" : ""}${last ? " last" : ""}`}>
          <Entry waiting={needsYou.has(line.id)} line={line} list={list} actions={actions} />
        </div>
      </div>;
    })}
  </div>;
});
