// The Teammates tab's one list: default first, then A to Z. All, Busy and Resting; Find from 13 teammates; the odd
// states (everyone resting, only one teammate). Rows are the desk kit's TeammateRow; words come from teamPageText.ts.
import { useLayoutEffect, useRef, useState } from "react";
import type { Teammate } from "../../lib/api";
import { PlusIcon } from "../../components/icons";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { TeammateRow } from "../desk/rows";
import { clockTime } from "../usage/limitText";
import { everyoneResting, filterMates, FIND_FROM, isBusy, isResting, teamOrder, whereWords, type Filter } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);

export function TeammateList({ mates, hidden, selected, onPick, onAdd }: {
  mates: Teammate[];
  hidden: boolean;
  selected: string | null;
  onPick: (name: string) => void;
  onAdd: () => void;
}) {
  const saved = useSavedAvatars();
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  // Keep the scroll container intact. Only return focus when leaving stacked detail.
  const list = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLDivElement>(null);
  const wasHidden = useRef(false);
  useLayoutEffect(() => {
    if (wasHidden.current && !hidden) {
      const row = returnTo.current?.querySelector("button");
      if (row) row.focus({ preventScroll: true });
      else (list.current?.querySelector("input") ?? list.current?.querySelector("button"))?.focus();
    }
    wasHidden.current = hidden;
  }, [hidden]);
  const all = teamOrder(mates);
  const n = all.length;
  const shown = filterMates(all, filter, n >= FIND_FROM ? q : "");
  const resting = everyoneResting(all, clock);
  const counts: [Filter, string][] = [["all", `All ${n}`], ["busy", `Busy ${all.filter(isBusy).length}`], ["rest", `Resting ${all.filter(isResting).length}`]];
  return (
    <div className="tp-list" hidden={hidden} ref={list}>
      {n > 1 && (
        <div className="tp-fil" role="group" aria-label="Show">
          {counts.map(([k, t]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{t}</button>)}
        </div>
      )}
      {n >= FIND_FROM && (
        <div className="tp-find">
          <input className="tp-field" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a teammate" aria-label="Find a teammate"
            onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
        </div>
      )}
      {resting && <div className="tp-say" role="status"><b>Everyone is resting</b><p>{resting}</p></div>}
      <div className="tp-rows" role="list" aria-label="Teammates">
        {shown.map((m) => {
          const w = whereWords(m, clock);
          return (
            <div role="listitem" key={m.name} ref={selected === m.name ? returnTo : null}>
              <TeammateRow mate={deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved })} state={w.state} does={m.does} where={w.where} quiet={w.quiet}
                needs={w.needs} isDefault={m.isDefault} selected={selected === m.name} onClick={() => onPick(m.name)} />
            </div>
          );
        })}
        {!shown.length && <p className="tp-muted tp-pad">{q.trim() ? `No teammate matches “${q.trim()}”.` : "No teammate here right now."}</p>}
      </div>
      {n === 1 && (
        <div className="tp-pad tp-one">
          <p className="tp-muted">One teammate is enough. A second one on another AI can carry on when @{all[0].name} rests.</p>
          <button type="button" className="btn" onClick={onAdd}><PlusIcon size={16} /> Add a teammate</button>
        </div>
      )}
    </div>
  );
}
