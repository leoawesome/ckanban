import { useRef, type ReactNode } from "react";
import { CheckIcon, ClockIcon } from "../../components/icons";
import { swipeActionOf, swipeAxis, swipeOffset, swipeRelease, type SwipeAction } from "./swipe";

/**
 * An Inbox row a finger can swipe on a touch screen: right for Mark done, left for Snooze (swipe.ts has the numbers). The
 * coloured layer behind says what letting go will do. A long swipe acts (`onAction` returns false when the Inbox
 * ignores it, and the row springs back), a short one springs back. Only touch drives it, sideways only
 * (`touch-action: pan-y` keeps the list scrolling); the tap after a swipe is swallowed so it doesn't open the ticket.
 * Off (`on` false) it is a plain wrapper: computers keep their hover buttons, and ⋯ stays for everyone.
 */
export function SwipeRow(props: { children: ReactNode } & ({ on: false } | {
  on: boolean;
  allowed: Record<SwipeAction, boolean>;
  onAction: (a: SwipeAction) => boolean;
})) {
  const row = useRef<HTMLDivElement>(null);
  const face = useRef<HTMLDivElement>(null);
  // Where the finger went down, and whether this touch became a swipe or a scroll.
  const drag = useRef<{ id: number; x: number; y: number; dx: number; axis: "swipe" | "scroll" | null } | null>(null);
  const swallowClick = useRef(false);

  const { on, children } = props;
  if (!on) return <div className="swipe-face">{children}</div>;
  const { allowed, onAction } = props;

  // The row's look is set straight on the elements (no re-render per finger move).
  const show = (dx: number) => {
    const r = row.current, f = face.current;
    if (!r || !f) return;
    const a = swipeActionOf(dx);
    const x = swipeOffset(dx, allowed);
    f.style.transform = x ? `translateX(${x}px)` : "";
    if (a && allowed[a]) r.dataset.dir = a;
    else delete r.dataset.dir;
    const armed = !!swipeRelease(dx, allowed);
    if (armed && r.dataset.armed === undefined) navigator.vibrate?.(8);
    if (armed) r.dataset.armed = "";
    else delete r.dataset.armed;
  };
  const springBack = () => {
    row.current?.classList.remove("dragging");
    show(0);
  };

  return (
    <div ref={row} className="swipe-row"
      onPointerDown={(e) => {
        if (e.pointerType !== "touch" || drag.current) return;
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, axis: null };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId || d.axis === "scroll") return;
        const dx = e.clientX - d.x;
        if (!d.axis) {
          d.axis = swipeAxis(dx, e.clientY - d.y);
          if (d.axis !== "swipe") return;
          row.current?.setPointerCapture(e.pointerId);
          row.current?.classList.add("dragging");
        }
        d.dx = dx;
        show(dx);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        drag.current = null;
        if (d.axis !== "swipe") return;
        swallowClick.current = true;
        // A touch browser sends the tap's click a moment after the finger lifts (later on a busy phone).
        setTimeout(() => { swallowClick.current = false; }, 400);
        row.current?.classList.remove("dragging");
        const a = swipeRelease(d.dx, allowed);
        if (a && onAction(a)) {
          // Off the screen the way it was going; the Inbox folds the row away meanwhile.
          if (face.current) face.current.style.transform = `translateX(${a === "done" ? 100 : -100}%)`;
        } else springBack();
      }}
      onPointerCancel={(e) => {
        if (drag.current?.id !== e.pointerId) return;
        drag.current = null;
        springBack();
      }}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}>
      <div className="swipe-under" aria-hidden>
        <span className="swipe-label swipe-done"><CheckIcon size={16} /> Mark done</span>
        <span className="swipe-label swipe-snooze">Snooze <ClockIcon size={16} /></span>
      </div>
      <div ref={face} className="swipe-face">{children}</div>
    </div>
  );
}
