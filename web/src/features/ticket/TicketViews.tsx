import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "../../components/icons";
import type { DrawerTab } from "../../app/keynav";

export function TicketViews({ tab, tabs, labels, onPick }: {
  tab: DrawerTab; tabs: DrawerTab[]; labels: Record<DrawerTab, ReactNode>;
  onPick: (tab: DrawerTab) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const earlier = useRef<HTMLButtonElement>(null);
  const later = useRef<HTMLButtonElement>(null);
  const center = (button: HTMLElement) => {
    const strip = ref.current!;
    strip.scrollLeft = button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2;
  };
  const page = (direction: number) => {
    const strip = ref.current!;
    // Advance to the first obscured tab, even with long counts or Resume beside the strip.
    const buttons = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'));
    const edge = direction < 0 ? strip.scrollLeft + earlier.current!.offsetWidth
      : strip.scrollLeft + strip.clientWidth - later.current!.offsetWidth;
    const next = direction < 0 ? buttons.reverse().find(b => b.offsetLeft < edge)
      : buttons.find(b => b.offsetLeft + b.offsetWidth > edge);
    if (next) center(next);
  };
  useLayoutEffect(() => {
    const strip = ref.current!;
    const update = () => {
      earlier.current!.hidden = strip.scrollLeft <= 1;
      later.current!.hidden = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
    };
    const reveal = () => {
      const selected = strip.querySelector<HTMLElement>(".active");
      if (!selected) return;
      // Center on selection or a layout change so the edge buttons clear the label.
      // A manual swipe only updates the arrows and never snaps back.
      center(selected);
      update();
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    for (const button of strip.children) observer.observe(button);
    strip.addEventListener("scroll", update);
    return () => { observer.disconnect(); strip.removeEventListener("scroll", update); };
  }, [tab, tabs.join()]);
  return (
    <div className="ticket-strip">
      <button type="button" className="tab-edge" hidden ref={earlier} aria-label="Earlier tabs" onClick={() => page(-1)}>
        <ChevronLeftIcon />
      </button>
      <nav ref={ref} className="tabs" role="tablist" aria-label="Ticket">
        {tabs.map((t, i) => (
          <button key={t} id={`ticket-tab-${t}`} role="tab" aria-selected={tab === t} aria-controls="ticket-tabpanel"
            className={tab === t ? "active" : ""} tabIndex={tab === t ? 0 : -1} onClick={e => { if (t === tab) center(e.currentTarget); onPick(t); }}
            onKeyDown={(e) => {
              const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
              if (to === null || e.altKey || e.metaKey || e.ctrlKey) return;
              e.preventDefault();
              e.stopPropagation();
              const index = (to + tabs.length) % tabs.length;
              (ref.current!.children[index] as HTMLElement).focus({ preventScroll: true });
              onPick(tabs[index]);
            }}>{labels[t]}</button>
        ))}
      </nav>
      <button type="button" className="tab-edge" hidden ref={later} aria-label="Later tabs" onClick={() => page(1)}>
        <ChevronRightIcon />
      </button>
    </div>
  );
}
