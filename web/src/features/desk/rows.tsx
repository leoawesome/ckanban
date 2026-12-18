// Rows and small pieces built from a face: a teammate in a list, a choice in a picker, the row of faces above a message
// box, and a seat on the bench. No fetching and no rules: the caller passes every word.
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRightIcon, MoreIcon, PlusIcon } from "../../components/icons";
import { DeskFace, EmptySeat } from "./DeskFace";
import { mateWords, type DeskMate, type DeskState } from "./desk";

export interface TeammateRowProps {
  mate: DeskMate;
  state?: DeskState;
  /** One plain line on what it does; "…" when it doesn't fit (its page shows it whole). */
  does: string;
  /** Where it is now: "2 desks, 2 meetings", "Resting till 17:30". */
  where?: string;
  /** Grey `where`: nothing is going on ("Resting till 17:30", "3 jobs"). */
  quiet?: boolean;
  /** What waits for the user, in amber: "1 needs you". */
  needs?: string;
  /** Shows the Default tag. */
  isDefault?: boolean;
  /** The one whose page is open beside the list. */
  selected?: boolean;
  onClick?: () => void;
}

/** A teammate in the Teammates list. On a phone `where` goes under the line about what it does. */
export function TeammateRow({ mate, state = "plain", does, where, quiet, needs, isDefault, selected, onClick }: TeammateRowProps) {
  return (
    <button type="button" className={`dk-row${selected ? " sel" : ""}`} aria-current={selected || undefined} onClick={onClick}>
      <DeskFace mate={mate} state={state} still={state !== "working"} />
      <span className="dk-row-n">
        <b>@{mate.handle}</b>{isDefault && <>{" "}<span className="dk-tag">Default</span></>}
        <small>{does}</small>
      </span>
      {(where || needs) && (
        <span className={`dk-row-w${quiet ? " quiet" : ""}`}>
          {where && <span>{where}</span>}{where && needs && <span className="dk-sep">, </span>}{needs && <span className="dk-needs">{needs}</span>}
        </span>
      )}
    </button>
  );
}

export interface OptionRowProps {
  mate?: DeskMate;
  state?: DeskState;
  /** Instead of the teammate's @handle. */
  title?: string;
  sub?: ReactNode;
  /** Why it can't be picked ("Resting till 16:00"): shown in place of `sub`, and a tap does nothing. */
  off?: string;
  /** true or false draws a radio mark (put the rows in a RadioGroup). Left out: a tap does it at once, with a chevron. */
  picked?: boolean;
  /** Instead of the chevron; null for nothing. */
  right?: ReactNode;
  onPick?: () => void;
}

/** One choice in a picker. An off row stays readable and reachable by keyboard, so its reason can be heard. */
export function OptionRow({ mate, state, title, sub, off, picked, right, onPick }: OptionRowProps) {
  const radio = picked !== undefined;
  const line = off ?? sub;
  return (
    <button type="button" className={`dk-opt${off ? " off" : ""}`} aria-disabled={off ? true : undefined}
      {...(radio ? { role: "radio", "aria-checked": picked } : {})} onClick={off ? undefined : onPick}>
      {radio && <span className={`dk-radio${picked ? " on" : ""}`} aria-hidden="true" />}
      {mate && <DeskFace mate={mate} state={state ?? (off ? "resting" : "plain")} still />}
      <span className="dk-opt-n"><b>{title ?? (mate ? `@${mate.handle}` : "")}</b>{line != null && <small>{line}</small>}</span>
      {right !== undefined ? right : !radio && !off && <ChevronRightIcon size={16} />}
    </button>
  );
}

/** Where an arrow key moves among `n` radios from `i`, wrapping round; null for other keys. */
export function radioStep(key: string, i: number, n: number): number | null {
  if (!n) return null;
  if (key === "ArrowRight" || key === "ArrowDown") return (i + 1) % n;
  if (key === "ArrowLeft" || key === "ArrowUp") return (i - 1 + n) % n;
  return key === "Home" ? 0 : key === "End" ? n - 1 : null;
}

/** A set of choices as one Tab stop: arrow keys, Home and End move between the radios inside and pick them. */
export function RadioGroup({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const radios = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])];
  // After every render: only the picked radio (or the first) is in the Tab order.
  useEffect(() => {
    const all = radios(), at = Math.max(0, all.findIndex((r) => r.getAttribute("aria-checked") === "true"));
    all.forEach((r, i) => { r.tabIndex = i === at ? 0 : -1; });
  });
  const onKeyDown = (e: KeyboardEvent) => {
    const all = radios(), i = all.indexOf(e.target as HTMLElement);
    const to = i < 0 ? null : radioStep(e.key, i, all.length);
    if (to === null) return;
    e.preventDefault();
    all[to].focus();
    all[to].click(); // an off row ignores it: focus still lands there, so its reason is read
  };
  return <div ref={ref} role="radiogroup" aria-label={label} className={className} onKeyDown={onKeyDown}>{children}</div>;
}

export interface FaceRowProps {
  compact?: boolean;
  /** What the row asks, for screen readers: "Who do you ask?" */
  label: string;
  mates: (DeskMate & { state?: DeskState })[];
  /** The picked handle. */
  picked?: string | null;
  onPick: (handle: string) => void;
  /** A last seat that opens the whole list ("All"). */
  more?: { label: string; onClick: () => void };
}

/** Faces sitting on the desk's edge, one to pick: above the message box, and "Who starts at the desk". Scrolls sideways
 *  inside itself when there are more than fit. */
export function FaceRow({ label, mates, picked, onPick, more, compact }: FaceRowProps) {
  return (
    <div className="dk-faces">
      <RadioGroup label={label} className="dk-faces-in">
        {mates.map((m) => (
          <button key={m.handle} type="button" role="radio" aria-checked={m.handle === picked} aria-label={mateWords(m, m.state)} title={compact ? `@${m.handle}` : undefined} className="dk-pick" onClick={() => onPick(m.handle)}>
            <DeskFace mate={m} size={compact ? 44 : undefined} state={m.state} still={m.state !== "working"} /><span className="dk-pick-n" aria-hidden="true">@{m.handle}</span>
          </button>
        ))}
      </RadioGroup>
      {more && <button type="button" className="dk-pick" onClick={more.onClick} title={more.label}>
        <span className="dk-seat" aria-hidden="true">{compact && more.label === "All" ? <MoreIcon size={16} /> : <PlusIcon size={16} />}</span>
        <span className={compact ? "sr-only" : "dk-pick-n"}>{more.label}</span>
      </button>}
    </div>
  );
}

/** The bench in the "At this desk" sheet: whoever sat here before or visited. Holds BenchSeat. */
export function Bench({ label, children }: { label: string; children: ReactNode }) {
  return <div className="dk-bench" role="group" aria-label={label}>{children}</div>;
}

export interface BenchSeatProps {
  /** Null: a free seat with a plus ("Ask someone"). */
  mate: DeskMate | null;
  state?: DeskState;
  /** The bold line; the @handle when left out. */
  title?: string;
  /** "just visited", "was here", "till 16:00" */
  note?: string;
  onClick?: () => void;
}

/** One seat on the bench. Without `onClick` it is only shown (nobody can be asked now). */
export function BenchSeat({ mate, state = "plain", title, note, onClick }: BenchSeatProps) {
  const inside = (
    <>
      {mate ? <DeskFace mate={mate} state={state} size={48} still /> : <EmptySeat size={48} />}
      <b>{title ?? (mate ? `@${mate.handle}` : "")}</b>{note && <span>{note}</span>}
    </>
  );
  return onClick ? <button type="button" className="dk-bench-seat" onClick={onClick}>{inside}</button> : <div className="dk-bench-seat">{inside}</div>;
}
