// The bottom of a board card: the time or step bar, then one line with the teammate, one status and the card's button
// (or when the work is usually done). A Backlog row's face is here too. The words and progress come from cardDesk.
import { type ReactNode, useMemo } from "react";
import { DeletedMark } from "../../components/DeletedMark";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { Letter } from "../desk/DeskRoom";
import { DeskFace, EmptySeat } from "../desk/DeskFace";
import type { CardDesk } from "../ticket/deskView";
import type { TimeBar as Bar } from "./finishTime";
import { TimeBar, TimeWords } from "./TimeBar";

const FACE = 22;

function useMate(who: string | null, ai: string) {
  const name = useOwnerName();
  const saved = useSavedAvatars();
  return useMemo(() => {
    if (!who) return null;
    const unnamed = !!name.waiting?.(who);
    return { ...deskMate(who, { ai, saved }), handle: name(who), gone: name.deleted?.(who) !== undefined, unnamed, label: unnamed ? "Teammate" : authorName(name, who) };
  }, [who, ai, saved, name]);
}

/** A row's face alone (Backlog, when its teammate isn't the board's usual one). */
export function RowFace({ who, ai }: { who: string; ai: string }) {
  const mate = useMate(who, ai)!;
  const label = mate.gone ? `${mate.label}, deleted` : mate.label;
  return <span className="card-face" role="img" title={label} aria-label={label}><DeskFace size={FACE} mate={mate} still /></span>;
}

interface Props {
  desk: CardDesk;
  ai: string;
  /** The status words' id (`…-turn`), for the card's description; the finish time gets `…-turn-time`. */
  id?: string;
  title?: string;
  /** The card's one status when it isn't the desk's words: Need me's kind chip, "Queued · #2", "Sign-in needed". */
  status?: ReactNode;
  /** When it is probably finished: a time bar in place of the step bar. */
  bar?: Bar | null;
  /** The card's one button, at the end of the line. */
  action?: ReactNode;
  /** No status at all: the Tracking row's cards ask for nothing. */
  quiet?: boolean;
  onDelivered?: () => void;
  /** After the status: a follow-up, plan use. They wrap under it when the line is full. */
  children?: ReactNode;
}

export function CardFoot({ desk: d, ai, id, title, status, bar, action, quiet, onDelivered, children }: Props) {
  const mate = useMate(d.who, ai);
  const working = d.state === "working";
  return <>
    {working && (bar ? <TimeBar bar={bar} /> : d.edge && d.edge.steps > 0 && (
      <progress className="card-progress" value={d.edge.done} max={d.edge.steps} aria-label="Completed steps" />
    ))}
    <div className={`card-foot${action ? " has-act" : ""}`}>
      <div className="card-foot-info">
        {/* The working face keeps its mark; the others leave the state to the one status beside them. No name until the
            list of teammates is here. */}
        {mate ? <span className="card-who"><span className="card-face" role="img" title={mate.label} aria-label={mate.label}>
          <DeskFace size={FACE} mate={mate} state={d.state} still={!working} showMark={working} />
        </span>{!mate.unnamed && <span aria-hidden className="card-handle">{mate.label}</span>}{mate.gone && <DeletedMark on />}</span> : <EmptySeat size={FACE} />}
        {working && onDelivered && (
          <svg aria-hidden="true" width="16" height="16" viewBox="144 86 50 50" className="card-delivery" onAnimationEnd={onDelivered}><Letter /></svg>
        )}
        {!quiet && <span className={`card-state${status ? "" : working ? " card-working" : d.warn ? " warn" : ""}`} id={id} title={title}>
          {status ?? (working && d.note ? d.note[0].toUpperCase() + d.note.slice(1) : <>{d.word}{d.note && ` · ${d.note}`}</>)}
        </span>}
        {children}
      </div>
      {action ?? (working && bar && <TimeWords bar={bar} id={id && `${id}-time`} short />)}
    </div>
  </>;
}
