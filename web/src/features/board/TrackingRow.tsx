import { useDroppable } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronDownIcon, EyeIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import type { Ticket } from "../../lib/api";
import { followUpWhen } from "../ticket/followUpText";
import { snoozeEndText, snoozeForever } from "../../lib/snooze";
import { usePhone } from "../../hooks/usePhone";
import { nextCheck, saysSnoozed } from "./columns";

const OPEN_KEY = "ckanban.trackingOpen";

/**
 * Whether the row is open: folded until the user opens it, then remembered in this browser like the folded tiles. A
 * search that matches a tracked card opens it until the search is cleared (`search`: its key), unless the user folds it.
 */
export function useTrackingOpen(search: string | null) {
  const [saved, setSaved] = useState(() => {
    try { return localStorage.getItem(OPEN_KEY) === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(OPEN_KEY, saved ? "1" : "0"); } catch {}
  }, [saved]);
  const [shutFor, setShutFor] = useState<string | null>(null);
  const open = search === null ? saved : shutFor !== search;
  const toggle = () => (search === null ? setSaved(!saved) : setShutFor(open ? search : null));
  return { open, toggle };
}

/** What dropping the dragged card on the row does (null: nothing is dragged). */
export type TrackDrop = "take" | "here" | "no" | null;
const DROP_LABEL = { take: "Drop here: Tracking only", here: "Already in Tracking", no: "Not a drop spot" };

/** The row keeps its own order (soonest check first), so its cards don't make room for a dragged one. */
const stay = () => null;

/** The line's hint: "1 snoozed, back in 24h", "2 snoozed", "next check Sat 10:00", or both; a phone has room for the snoozed ones only. */
function rowHint(tickets: Ticket[], now: Date, phone: boolean): string {
  const snoozed = tickets.filter(saysSnoozed);
  const check = nextCheck(tickets);
  const checks = check && `next check ${followUpWhen(check, now)}`;
  if (!snoozed.length) return checks || "";
  const says = `${snoozed.length} snoozed`;
  if (phone) return says;
  const until = snoozed[0].snoozed.until;
  return checks ? `${says} · ${checks}` : snoozed.length === 1 && !snoozeForever(until) ? `${says}, ${snoozeEndText(until, +now)}` : says;
}

/**
 * Tickets on Tracking only and snoozed ones, under In Progress: one calm line with the count and what comes next, that
 * opens to their cards (`children`). `lit`: the dragged card is over it. The board draws it only while there is such a card.
 */
export function TrackingRow({ tickets, open, onToggle, drop, lit, children }: {
  tickets: Ticket[]; open: boolean; onToggle: () => void; drop: TrackDrop; lit: boolean; children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: "col:tracking", data: { column: "tracking" } });
  const list = useId();
  const timed = tickets.some((t) => t.followUp || t.snoozed);
  const hint = rowHint(tickets, new Date(useNow(timed)), usePhone());
  const n = tickets.length;
  return (
    <section ref={setNodeRef} className={`column tile col-tracking${open ? "" : " calm-clear"}${lit && drop === "take" ? " over" : ""}${drop ? " drag-on" : ""}`} aria-label="Tracking">
      <h2 className="track-title">
        <button type="button" className="track-head" aria-expanded={open} aria-controls={open ? list : undefined} onClick={onToggle}
          title="Tickets on Tracking only: they never ask for you. Follow-ups still come. Snoozed tickets rest here too, until the snooze ends or something urgent comes up.">
          <span className="need-clear-ok track-eye" aria-hidden><EyeIcon size={16} /></span>
          <span className="need-clear-title">Tracking</span>
          <span className="track-count" aria-label={`${n} ${n === 1 ? "ticket" : "tickets"}`}>{n}</span>
          {hint && <span className="need-clear-hint">{hint}</span>}
          <span className="track-chev" aria-hidden><ChevronDownIcon size={16} /></span>
        </button>
      </h2>
      {open && (
        <SortableContext items={tickets.map((t) => t.id)} strategy={stay}>
          <div className="column-body" id={list} role="list" aria-label="Tracking tickets">{children}</div>
        </SortableContext>
      )}
      {drop && (
        <div className={`tile-drop${drop === "take" ? "" : " no-drop"}`} aria-hidden>
          <div className="tile-drop-label"><b>{DROP_LABEL[drop]}</b></div>
        </div>
      )}
    </section>
  );
}
