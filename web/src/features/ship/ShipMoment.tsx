import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Ticket } from "../../lib/api";
import { CheckIcon, CloseIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { isOwnAction } from "../helper/sounds";
import { landedLine, onShip, shipPlan } from "./shipEvents";
import { bump, burst, doneTarget, playCard, takeSnap, tokenMs } from "./shipFx";

/** How long the "Feature landed" banner stays (ms) unless closed. */
export const BANNER_MS = 7000;
/** At most this many cards play their stamp and flight in one moment; the rest only count. */
const MAX_CARDS = 3;

type Banner = { key: number; title: string; line: string; more: number };

/**
 * The board's shipping moment (shipEvents.ts `onShip`): each visible card that reached Done gets its stamp, burst and
 * flight into Done (shipFx.ts), the Done count bumps once, a toast says "Shipped: <title>" (or "Shipped 3 tickets"; "Moved to Done" for unfinished work),
 * and a feature that landed gets the "Feature landed" banner. Mounted beside the board, so nothing plays while it isn't shown.
 */
export function ShipMoment({ board, tickets }: { board: string | null; tickets: Ticket[] }) {
  const live = useRef({ board, tickets });
  live.current = { board, tickets };
  const [banner, setBanner] = useState<Banner | null>(null);

  useEffect(() => onShip((e) => {
    const { board: shown, tickets: list } = live.current;
    if (e.board !== shown) return;
    const byId = new Map(list.map((t) => [t.id, t]));
    const words = (id: string) => e.moved.has(id) ? "Moved to Done" : "Shipped";
    const landed = new Set(e.landed);
    const plan = shipPlan(e, (id) => isOwnAction(`${e.board}/${id}`));
    let bumped = false;
    const arrive = () => {
      if (bumped) return;
      bumped = true;
      bump(doneTarget().count);
    };
    // The cards that were on screen play first; the toast and banner follow as they reach Done.
    let flying = 0;
    if (e.live) {
      for (const id of e.shipped) {
        const snap = takeSnap(id);
        if (!snap || flying >= MAX_CARDS) continue;
        flying++;
        playCard(snap, landed.has(id) ? "Landed" : words(id) === "Shipped" ? "Shipped" : "Done", arrive);
      }
    }
    if (!flying) arrive();
    const after = flying ? tokenMs("--dur-ship-hold", 560) + tokenMs("--dur-ship-fly", 480) + 60 : 0;
    setTimeout(() => {
      if (plan.toast) {
        const t = plan.toast.length === 1 ? byId.get(plan.toast[0]) : null;
        if (t) toast(<>{words(t.id)}: <b>{t.title}</b></>, { tone: "ok" });
        else if (plan.toast.length > 1) toast(plan.toast.some((id) => words(id) !== "Shipped") ? `Moved ${plan.toast.length} tickets to Done` : `Shipped ${plan.toast.length} tickets`, { tone: "ok" });
      }
      const f = plan.banner && byId.get(plan.banner.id);
      if (plan.banner && f) setBanner({ key: Date.now(), title: f.title, line: landedLine(f), more: plan.banner.more });
    }, after);
  }), []);

  // Another board: its banner goes.
  useEffect(() => setBanner(null), [board]);
  return banner ? <LandedBanner key={banner.key} banner={banner} onClose={() => setBanner(null)} /> : null;
}

function LandedBanner({ banner, onClose }: { banner: Banner; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Closes by itself after 7s; hovering or focusing it holds it open, and the clock starts again on leaving.
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const arm = () => { clearTimeout(timer.current); timer.current = setTimeout(() => close.current(), BANNER_MS); };
  const hold = () => clearTimeout(timer.current);
  useEffect(() => { arm(); return hold; }, []);
  // Reserve the banner's full height for phone toasts, even as the title reflows.
  useLayoutEffect(() => {
    const el = ref.current!;
    const style = document.body.style;
    const measure = () => style.setProperty("--landed-height", `${el.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el, { box: "border-box" });
    return () => {
      observer.disconnect();
      style.removeProperty("--landed-height");
    };
  }, []);
  // A few bursts along its top edge as it arrives.
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const timers = [0.12, 0.5, 0.88].map((f, k) => setTimeout(() => burst(r.left + r.width * f, r.top + 20, 12, 1.2), k * 150));
    return () => timers.forEach(clearTimeout);
  }, []);
  const more = banner.more > 0 ? `and ${banner.more} more ${banner.more === 1 ? "feature" : "features"}` : "";
  const line = [banner.line, more].filter(Boolean).join(" · ");
  return (
    <div ref={ref} className="landed-banner" role="status" onMouseEnter={hold} onMouseLeave={arm} onFocus={hold}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) arm(); }}>
      <span className="landed-check" aria-hidden><CheckIcon size={20} /></span>
      <div className="landed-body">
        <div className="landed-kicker">Feature landed</div>
        <div className="landed-title">{banner.title}</div>
        {line && <div className="landed-line">{line}</div>}
      </div>
      <button className="icon-btn landed-close" aria-label="Close" onClick={onClose}><CloseIcon size={16} /></button>
    </div>
  );
}
