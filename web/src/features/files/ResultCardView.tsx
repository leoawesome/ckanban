import { useContext, useState, type ComponentType } from "react";
import { DeletedMark } from "../../components/DeletedMark";
import { authorName, useDeleted, useOwnerName } from "../../hooks/botNames";
import { useAvatar } from "../avatar/AvatarFace";
import type { ResultCard as Card } from "../../lib/api";
import { FileLinkContext } from "../../lib/fileLinkContext";
import { QuestionText } from "../ticket/QuestionText";
import {
  ArrowUpRightIcon, CheckIcon, ChevronRightIcon, CompassIcon, FileTextIcon, FlaskIcon, HammerIcon, MagnifierIcon,
  PenIcon, QuestionIcon, WarnIcon, WrenchIcon,
} from "../../components/icons";
import { DeskFace } from "../desk/DeskFace";
import { sentTime } from "../../lib/time";
import { wakeLabel } from "../chat/chatTurns";
import { Turn } from "../chat/ConvTurn";
import { type Delivery, mateOf, resultBadge, resultMeta, splitResults } from "./taskResults";
import { usePlanRate } from "../../hooks/usePlanTotals";

/** Each role label's icon (taskResults.ts mateOf names the key). */
const MATE_ICON: Record<string, ComponentType<{ size?: number }>> = {
  build: HammerIcon, test: FlaskIcon, review: MagnifierIcon, explore: CompassIcon, design: PenIcon, fix: WrenchIcon, task: CheckIcon,
};

type ResultCard = Card & { author: string | null; delivery?: Delivery };

function AuthorFace({ author, size }: { author: string; size: number }) {
  return <DeskFace mate={{ handle: author, look: useAvatar(author), gone: useDeleted(author) }} size={size} ai={false} still />;
}

function MateFace({ r, turn = false }: { r: ResultCard; turn?: boolean }) {
  return (
    <span className={`mate-av${turn ? " turn-av" : ""}${r.author ? " known" : ""}`} aria-hidden>
      {r.author ? <AuthorFace author={r.author} size={turn ? 32 : 36} /> : <QuestionIcon size={16} />}
    </span>
  );
}

function Role({ kind }: { kind: Card["kind"] }) {
  const m = mateOf(kind);
  const Icon = MATE_ICON[m.key];
  return <span className="result-role"><span aria-hidden><Icon size={14} /></span>{m.name}</span>;
}

/** What an opened result shows under its title: the summary, the meta line and Report · Open task. */
function ResultBody({ r, id, onOpenTicket }: { r: ResultCard; id: string; onOpenTicket: (id: string) => void }) {
  const files = useContext(FileLinkContext);
  const summary = r.delivery?.summary || r.summary;
  const time = r.delivery && sentTime(r.delivery.at);
  const meta = resultMeta(r, undefined, usePlanRate());
  return (
    <div className="result-body" id={id}>
      {summary?.trim() && <QuestionText className="result-summary" text={summary} />}
      {meta && <p className="result-meta">{meta}</p>}
      <div className="result-acts">
        {r.report && files && <button type="button" className="act-btn" title={r.report} onClick={() => files.open(r.report!)}><FileTextIcon size={14} /> Report</button>}
        <button type="button" className="act-btn" onClick={() => onOpenTicket(r.ticketId)}><ArrowUpRightIcon size={14} /> Open task</button>
      </div>
      {r.delivery && time && <details className="wake-note">
        <summary>Board update</summary>
        {wakeLabel(r.delivery.wake)} · {r.ticketId} · <time dateTime={r.delivery.at} title={time.title}>{time.text}</time>
        {r.delivery.ideas && <div className="result-ideas">Noticed but left alone: {r.delivery.ideas}</div>}
      </details>}
    </div>
  );
}

const rid = (r: ResultCard) => `result-${r.ticketId}-${r.at.replace(/\W/g, "")}`;

/** One disclosure per result, including when several arrive together. */
function TeamRow({ r, onOpenTicket }: { r: ResultCard; onOpenTicket: (id: string) => void }) {
  const time = sentTime(r.at);
  const [open, setOpen] = useState(false);
  const m = mateOf(r.kind);
  const ownerName = useOwnerName();
  const badge = resultBadge(r);
  return (
    <div className={`team-row k-${m.key}${open ? " open" : ""}`}>
      <button type="button" className="result-head" aria-expanded={open} aria-controls={open ? rid(r) : undefined} onClick={() => setOpen((v) => !v)}>
        <MateFace r={r} />
        <span className="result-main">
          <span className="result-by">
            {r.author && <><b>{authorName(ownerName, r.author)}</b><DeletedMark who={r.author} /></>}
            <Role kind={r.kind} />
            <time dateTime={r.at} title={time.title}>{time.text}</time>
          </span>
          <span className="result-outcome">
            <span aria-hidden><CheckIcon size={16} /></span>
            <span className={r.kind === "test" ? "passed" : "sr-only"}>{badge.text}</span>
            {open ? <b>{r.title}</b> : <span className="result-preview">{r.summary?.trim() || r.title}</span>}
          </span>
        </span>
        <span className="result-chev" aria-hidden><ChevronRightIcon size={14} /></span>
      </button>
      {open && <ResultBody r={r} id={rid(r)} onOpenTicket={onOpenTicket} />}
    </div>
  );
}

/**
 * A result that needs the user: its own message from the teammate, red (problem) or amber (question). Open when it
 * came after the user's last own message (seenUntil), closed when older (the user has already answered since).
 */
function AttentionMessage({ r, seenUntil, onOpenTicket }: { r: ResultCard; seenUntil?: string; onOpenTicket: (id: string) => void }) {
  // The user's own choice once they tap it; until then it follows seenUntil (the chat page may load after this).
  const [picked, setOpen] = useState<boolean | null>(null);
  const open = picked ?? (!seenUntil || r.at > seenUntil);
  const m = mateOf(r.kind);
  const ownerName = useOwnerName();
  const badge = resultBadge(r);
  const ask = badge.tone === "ask";
  return (
    <Turn start at={r.at} name={r.author ? <>{authorName(ownerName, r.author)}<DeletedMark who={r.author} /></> : <Role kind={r.kind} />} sub={r.author && <Role kind={r.kind} />} avatar={<MateFace r={r} turn />}
      className={`mate-turn k-${m.key}`}>
      <div className={`alert-msg ${ask ? "ask" : "bad"}${open ? " open" : ""}`}>
        <button type="button" className="result-head" aria-expanded={open} aria-controls={open ? rid(r) : undefined} onClick={() => setOpen(!open)}>
          <span className="result-icon" aria-hidden>{ask ? <QuestionIcon size={16} /> : <WarnIcon size={16} />}</span>
          <span className="result-chip">{badge.text}</span>
          <span className="result-title">{r.title}</span>
          <span className="result-chev" aria-hidden><ChevronRightIcon size={14} /></span>
        </button>
        {open && <ResultBody r={r} id={rid(r)} onOpenTicket={onOpenTicket} />}
      </div>
    </Turn>
  );
}

/**
 * Tool tickets' results in their parent's chat (stored on the parent, placed by time like the status notes; all of
 * one place come together): the ones that went well as one team message, each one that needs the user as its own.
 * seenUntil: the time of the user's last own message.
 */
export function TaskResults({ results, seenUntil, onOpenTicket }: { results: ResultCard[]; seenUntil?: string; onOpenTicket: (id: string) => void }) {
  const { good, attention } = splitResults(results);
  return (
    <>
      {good.length > 0 && <div className="team-msg">
        {good.map(r => <TeamRow key={rid(r)} r={r} onOpenTicket={onOpenTicket} />)}
      </div>}
      {attention.map((r) => <AttentionMessage key={rid(r)} r={r} seenUntil={seenUntil} onOpenTicket={onOpenTicket} />)}
    </>
  );
}

