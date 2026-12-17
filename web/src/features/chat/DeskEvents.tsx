// What happened at the desk, as small centred lines in the chat: someone's credit ran out, someone else carried on (with
// Undo while that is still possible), teammates went into a meeting. The chat of whoever sat here before opens from its
// line, read only.
import { useState, type ReactNode } from "react";
import { api, showTicket, type Huddle, type SessionEntry, type Ticket, type TryIt } from "../../lib/api";
import { toast } from "../../components/toast";
import { fullTime } from "../../lib/time";
import { AI_NAMES } from "../../lib/models";
import { seatsIn } from "../huddle/meetingPeople";
import { at, stepAt } from "../ticket/deskView";
import { EarlierChat } from "./EarlierChat";

/** One line: the words, its time in the tooltip, and at most one button. */
export function DeskEvent({ time, old, children }: { time?: string | null; old?: boolean; children: ReactNode }) {
  return <div className={`dk-event${old ? " inherited" : ""}`} title={time ? fullTime(time) : undefined}>{children}</div>;
}

/** "@codex carries on from step 5 [Undo]", under "@claude ran out of credit at 14:12" when that was why. */
export function CarriedOn({ slug, ticket, entry, old, tries, onError }: {
  slug: string; ticket: Ticket; entry: SessionEntry; old: boolean;
  /** The earlier chat's own "Try this" cards: they show at its end, not loose in this one. */
  tries?: TryIt[];
  onError: (m: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const h = entry.handoff!;
  // Who it was: the bench knows the teammates; an older hand-over only has the AIs.
  const been = ticket.desk?.been?.filter((b) => b.kind === "desk") ?? [];
  const i = been.findIndex((b) => !!b.from && Math.abs(Date.parse(b.from) - Date.parse(h.at)) < NEAR_MS);
  const to = i >= 0 ? been[i].who : h.to, from = i > 0 ? been[i - 1].who : h.from;
  const step = stepAt(ticket.runPlan, h.at);
  const canUndo = !old && ticket.desk?.undo?.at === h.at;
  const undo = async () => {
    setBusy(true);
    try {
      const r = await api.deskUndo(slug, ticket.id);
      showTicket(slug, r.ticket);
      toast(r.undone.message);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {h.reason === "limit" && <DeskEvent time={h.at} old={old}>@{from} ran out of credit</DeskEvent>}
      <DeskEvent time={h.at} old={old}>
        <span>@{to} carries on{step ? ` from step ${step}` : ""}</span>
        {canUndo && <button type="button" className="link-btn" disabled={busy} onClick={() => void undo()}>Undo</button>}
        <button type="button" className="link-btn quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>Earlier chat with @{from}</button>
      </DeskEvent>
      {open && <EarlierChat slug={slug} ticketId={ticket.id} earlier={h.earlier} title={`Earlier chat with @${from}`} summary={h.summary} ai={AI_NAMES[h.from]} tries={tries} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "@codex's turn was undone", with its chat to look back at. */
export function UndoneTurn({ slug, ticketId, entry, old }: { slug: string; ticketId: string; entry: SessionEntry; old: boolean }) {
  const [open, setOpen] = useState(false);
  const u = entry.undone!;
  return (
    <>
      <DeskEvent time={entry.at} old={old}>
        <span>{entry.text.replace(/\.$/, "")}</span>
        <button type="button" className="link-btn quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>Its chat</button>
      </DeskEvent>
      {open && <EarlierChat slug={slug} ticketId={ticketId} earlier={u.earlier} title={u.who ? `Chat with @${u.who}` : "Earlier chat"} undone ai={u.provider ? AI_NAMES[u.provider] : ""} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The bench's time and the hand-over's are written in one go, a moment apart at most. */
const NEAR_MS = 5000;

/** "4 teammates went into the meeting room", or when it will start. */
export function MeetingEvent({ huddle: h }: { huddle: Huddle }) {
  const n = seatsIn(h).length;
  return (
    <DeskEvent time={h.createdAt}>{h.cancelledAt ? "The meeting was called off"
      : h.waitUntil ? `The meeting starts at ${at(h.waitUntil)}, when ${n === 1 ? "it" : n === 2 ? "both" : `all ${n}`} can come`
      : `${n} ${n === 1 ? "teammate" : "teammates"} went into the meeting room`}</DeskEvent>
  );
}
