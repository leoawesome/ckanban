// The time bar (design system, "Time bar"): on a working card in place of the step bar, and as the bottom edge of the
// open ticket's header. It has no animation: it grows a little every 30 seconds.
import { timeText, type TimeBar as Bar } from "./finishTime";

/** The bar alone. Screen readers hear the words shown beside it, not a percentage. */
export function TimeBar({ bar, head = false }: { bar: Bar; head?: boolean }) {
  return <progress className={`card-progress time-bar${bar.late ? " late" : ""}${head ? " head-time" : ""}`} value={bar.share} max={1}
    aria-label="Finish time" aria-valuetext={timeText(bar)} />;
}

/** "usually done by 14:20", the time in bold. */
export function TimeWords({ bar, id }: { bar: Bar; id?: string }) {
  return <span className="time-words" id={id}>{bar.words}{bar.time && <> <b>{bar.time}</b></>}</span>;
}
