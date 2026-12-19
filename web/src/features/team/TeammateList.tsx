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

export function TeammateList({ mates, hidden, editing, selected, onPick, onAdd }: {
  mates: Teammate[];
  hidden: boolean;
  editing: boolean;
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
  const pickedIndex = useRef(0);
  const wasHidden = useRef(false);
  useLayoutEffect(() => {
    if (wasHidden.current && !hidden && !editing) {
      const row = returnTo.current?.querySelector("button");
      if (row) row.focus({ preventScroll: true });
      else if (list.current) {
        const find = list.current.querySelector("input");
        const rows = list.current.querySelector(".tp-rows")?.children;
        // If Find is above the viewport, use the row that took the missing person's place.
        const nearby = rows && (!find || find.getBoundingClientRect().top < list.current.getBoundingClientRect().top)
          ? rows[Math.min(pickedIndex.current, rows.length - 1)]?.querySelector("button") : null;
        (nearby ?? find ?? list.current.querySelector("button"))?.focus({ preventScroll: true });
      }
    }
    wasHidden.current = hidden;
  }, [hidden, editing]);
  const all = teamOrder(mates);
  const n = all.length;
  const showFind = n >= FIND_FROM || !!q;
  const shown = filterMates(all, filter, q);
  const resting = everyoneResting(all, clock);
  const counts: [Filter, string][] = [["all", `All ${n}`], ["busy", `Busy ${all.filter(isBusy).length}`], ["rest", `Resting ${all.filter(isResting).length}`]];
  return (
    <div className="tp-list" hidden={hidden} ref={list}>
      {n > 1 && (
        <div className="tp-fil" role="group" aria-label="Show">
          {counts.map(([k, t]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{t}</button>)}
        </div>
      )}
      {showFind && (
        <div className="tp-find">
          <input className="tp-field" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a teammate" aria-label="Find a teammate"
            onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
        </div>
      )}
      {resting && <div className="tp-say" role="status"><b>Everyone is resting</b><p>{resting}</p></div>}
      <div className="tp-rows" role="list" aria-label="Teammates">
        {shown.map((m, index) => {
          const w = whereWords(m, clock);
          return (
            <div role="listitem" key={m.name} ref={selected === m.name ? returnTo : null}>
              <TeammateRow mate={{ ...deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved }), handle: m.handle ?? m.name }} state={w.state} does={m.botId ? m.runsOn.aiName : m.does} where={w.where} quiet={w.quiet}
                needs={w.needs} isDefault={m.isDefault} selected={selected === m.name} onClick={() => { pickedIndex.current = index; onPick(m.name); }} />
            </div>
          );
        })}
        {!shown.length && <p className="tp-muted tp-pad">{q.trim() ? `No teammate matches “${q.trim()}”.` : "No teammate here right now."}</p>}
      </div>
      {all[0]?.botId && <p className="tp-pad tp-muted">Available on every board on this Mac. Project notes stay with each board.</p>}
      {n === 1 && !all[0]?.botId && (
        <div className="tp-pad tp-one">
          <p className="tp-muted">One teammate is enough. A second one on another AI can carry on when @{all[0].name} rests.</p>
          <button type="button" className="btn" onClick={onAdd}><PlusIcon size={16} /> Add a teammate</button>
        </div>
      )}
    </div>
  );
}
