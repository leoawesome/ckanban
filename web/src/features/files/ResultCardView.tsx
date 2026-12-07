import { useContext, useState, type ComponentType } from "react";
import type { ResultCard } from "../../lib/api";
import { FileLinkContext } from "../../lib/fileLinkContext";
import { QuestionText } from "../ticket/QuestionText";
import {
  ArrowUpRightIcon, CheckIcon, ChevronRightIcon, CompassIcon, FileTextIcon, FlaskIcon, HammerIcon, MagnifierIcon,
  QuestionIcon, WarnIcon, WrenchIcon,
} from "../../components/icons";
import { Turn } from "../chat/ConvTurn";
import { mateOf, resultBadge, resultMeta, splitResults } from "./taskResults";
import { usePlanRate } from "../../hooks/usePlanTotals";

/** Each teammate's face icon (taskResults.ts mateOf names the key). */
const MATE_ICON: Record<string, ComponentType<{ size?: number }>> = {
  build: HammerIcon, test: FlaskIcon, review: MagnifierIcon, explore: CompassIcon, fix: WrenchIcon, task: CheckIcon,
};

/** A teammate's round face; badge: "!" (red) or "?" (amber) on a result that needs the user. */
function MateFace({ kind, badge, className = "" }: { kind?: string | null; badge?: "!" | "?"; className?: string }) {
  const m = mateOf(kind);
  const Icon = MATE_ICON[m.key];
  return (
    <span className={`mate-av k-${m.key} ${className}`.trim()} aria-hidden>
      <Icon size={className.includes("turn-av") ? 14 : 12} />
      {badge && <span className={`mate-badge${badge === "?" ? " ask" : ""}`}>{badge}</span>}
    </span>
  );
}

/** What an opened result shows under its title: the summary, the meta line and Report · Open task. */
function ResultBody({ r, who, id, onOpenTicket }: { r: ResultCard; who?: string; id: string; onOpenTicket: (id: string) => void }) {
  const files = useContext(FileLinkContext);
  const meta = resultMeta(r, who, usePlanRate());
  return (
    <div className="result-body" id={id}>
      {r.summary && <QuestionText className="result-summary" text={r.summary} />}
      {meta && <p className="result-meta">{meta}</p>}
      <div className="result-acts">
        {r.report && files && <button type="button" className="act-btn" onClick={() => files.open(r.report!)}><FileTextIcon size={14} /> Report</button>}
        <button type="button" className="act-btn" onClick={() => onOpenTicket(r.ticketId)}><ArrowUpRightIcon size={14} /> Open task</button>
      </div>
    </div>
  );
}

const rid = (r: ResultCard) => `result-${r.ticketId}-${r.at.replace(/\W/g, "")}`;

/** One task in the team message: face, "Passed" for tests, title on one line; a tap opens it in place. */
function TeamRow({ r, onOpenTicket }: { r: ResultCard; onOpenTicket: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const m = mateOf(r.kind);
  const badge = resultBadge(r);
  return (
    <div className={`team-row k-${m.key}${open ? " open" : ""}`}>
      <button type="button" className="result-head" aria-expanded={open} aria-controls={open ? rid(r) : undefined} onClick={() => setOpen((v) => !v)}>
        <MateFace kind={r.kind} />
        <span className="sr-only">{m.name}, {badge.text}:</span>
        {r.kind === "test" && <span className="result-chip ok" aria-hidden>{badge.text}</span>}
        <span className="result-title">{r.title}</span>
        <span className="result-chev" aria-hidden><ChevronRightIcon size={14} /></span>
      </button>
      {open && <ResultBody r={r} who={m.name} id={rid(r)} onOpenTicket={onOpenTicket} />}
    </div>
  );
}

/** Results that went well and land in the same place: one "Tasks" message, a lead row with the faces when 2 or more. */
function TeamMessage({ results, onOpenTicket }: { results: ResultCard[]; onOpenTicket: (id: string) => void }) {
  const at = results.reduce((a, r) => (r.at > a ? r.at : a), results[0].at);
  return (
    <Turn start avatar={null} name="Tasks" at={at} className="no-av team-turn">
      <div className="team-msg">
        {results.length > 1 && (
          <div className="team-lead">
            <span className="team-faces" aria-hidden>{results.slice(0, 4).map((r) => <MateFace key={rid(r)} kind={r.kind} />)}</span>
            {results.length} tasks finished
          </div>
        )}
        {results.map((r) => <TeamRow key={rid(r)} r={r} onOpenTicket={onOpenTicket} />)}
      </div>
    </Turn>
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
  const badge = resultBadge(r);
  const ask = badge.tone === "ask";
  return (
    <Turn start at={r.at} name={m.name} avatar={<MateFace kind={r.kind} badge={ask ? "?" : "!"} className="turn-av" />}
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
      {good.length > 0 && <TeamMessage results={good} onOpenTicket={onOpenTicket} />}
      {attention.map((r) => <AttentionMessage key={rid(r)} r={r} seenUntil={seenUntil} onOpenTicket={onOpenTicket} />)}
    </>
  );
}

