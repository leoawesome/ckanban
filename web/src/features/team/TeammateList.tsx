// The Team page's Teammates tab: one card each, default first, then A to Z. All, Busy and Resting; Find from 13
// teammates; the odd states (everyone resting, only one teammate). Words come from teamPageText.ts.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Teammate, type TeammatePlace } from "../../lib/api";
import { PlusIcon } from "../../components/icons";
import { usePhone } from "../../hooks/usePhone";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskFace } from "../desk/DeskFace";
import { clockTime } from "../usage/limitText";
import { cardNow, cardTag, everyoneResting, filterMates, FIND_FROM, hasPlaces, isBusy, isResting, runsOnText, teamOrder, whereWords, type Filter } from "./teamPageText";

const clock = (iso: string) => clockTime(iso);

/** Where the busy teammates are, read again with each new list (a cheap read from memory on the server). */
function usePlaces(slug: string, mates: Teammate[]) {
  const [places, setPlaces] = useState<Record<string, TeammatePlace[]>>({});
  useEffect(() => {
    let live = true;
    const busy = mates.filter(hasPlaces);
    // A read that fails keeps the words of the last one.
    for (const m of busy) api.teammateNow(slug, m.name).then((n) => { if (live && Array.isArray(n?.places)) setPlaces((p) => ({ ...p, [m.name]: n.places })); }, () => {});
    return () => { live = false; };
  }, [slug, mates]);
  return places;
}

export function TeammateList({ slug, mates, hidden, editing, selected, onPick, onAdd }: {
  slug: string;
  mates: Teammate[];
  /** A teammate is open: the cards stay in place, out of sight, so going back finds them as they were. */
  hidden: boolean;
  editing: boolean;
  /** The teammate opened last: Back puts the keyboard on its card. */
  selected: string | null;
  onPick: (name: string) => void;
  onAdd: () => void;
}) {
  const saved = useSavedAvatars();
  const phone = usePhone();
  const places = usePlaces(slug, mates);
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  // Keep the scroll container intact. Only return focus when leaving a teammate.
  const list = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLDivElement>(null);
  const pickedIndex = useRef(0);
  const wasHidden = useRef(false);
  useLayoutEffect(() => {
    if (wasHidden.current && !hidden && !editing) {
      const card = returnTo.current?.querySelector("button");
      if (card) card.focus({ preventScroll: true });
      else if (list.current) {
        const find = list.current.querySelector("input");
        const cards = list.current.querySelector(".tp-cards")?.children;
        // If Find is above the viewport, use the card that took the missing person's place.
        const nearby = cards && (!find || find.getBoundingClientRect().top < list.current.getBoundingClientRect().top)
          ? cards[Math.min(pickedIndex.current, cards.length - 1)]?.querySelector("button") : null;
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
      <div className="tp-wide">
        {(n > 1 || showFind) && (
          <div className="tp-bar">
            {n > 1 && (
              <div className="tp-fil" role="group" aria-label="Show">
                {counts.map(([k, t]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{t}</button>)}
              </div>
            )}
            {showFind && (
              <input className="tp-field tp-find" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a teammate" aria-label="Find a teammate"
                onKeyDown={(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } }} />
            )}
          </div>
        )}
        {resting && <div className="tp-say" role="status"><b>Everyone is resting</b><p>{resting}</p></div>}
        <div className="tp-cards" role="list" aria-label="Teammates">
          {shown.map((m, index) => {
            const w = whereWords(m, clock), tag = cardTag(m);
            return (
              <div role="listitem" key={m.name} ref={selected === m.name ? returnTo : null}>
                <button type="button" className="tp-card" onClick={() => { pickedIndex.current = index; onPick(m.name); }}>
                  <span className="tp-card-who">
                    <DeskFace mate={deskMate(m.name, { ai: m.runsOn.ai, name: m.label, saved })} state={w.state} size={phone ? 52 : 64} ai={false} still={w.state !== "working"} />
                    <span className="tp-card-n"><b>@{m.handle ?? m.name}</b><small>{runsOnText(m.runsOn)}</small></span>
                  </span>
                  <span className="tp-card-now tp-clamp2">{cardNow(m, places[m.name] ?? null, clock)}</span>
                  <span className="tp-card-tags">
                    {tag && <span className="dk-tag">{tag}</span>}
                    {w.needs && <span className="dk-tag need">{w.needs}</span>}
                    {m.isDefault && <span className="dk-tag">Default</span>}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        {!shown.length && <p className="tp-muted" role="status">{q.trim() ? `No teammate matches “${q.trim()}”.` : "No teammate here right now."}</p>}
        {n === 1 && !all[0].botId && (
          <div className="tp-one">
            <p className="tp-muted">One teammate is enough. A second one on another AI can carry on when @{all[0].handle ?? all[0].name} rests.</p>
            <button type="button" className="btn" onClick={onAdd}><PlusIcon size={16} /> Add a teammate</button>
          </div>
        )}
        {all[0]?.botId && <p className="tp-note">Available on every board on this Mac. Project notes stay with each board.</p>}
      </div>
    </div>
  );
}
