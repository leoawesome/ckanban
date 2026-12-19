import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { DrawerTab } from "../../app/keynav";

export function TicketViews({ tab, tabs, labels, onPick }: {
  tab: DrawerTab; tabs: DrawerTab[]; labels: Record<DrawerTab, ReactNode>;
  onPick: (tab: DrawerTab) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const center = (button: HTMLElement) => {
    const strip = ref.current!;
    strip.scrollLeft = button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2;
  };
  useLayoutEffect(() => {
    const strip = ref.current!;
    const reveal = () => {
      const selected = strip.querySelector<HTMLElement>(".active");
      if (!selected) return;
      center(selected);
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    for (const button of strip.children) observer.observe(button);
    return () => observer.disconnect();
  }, [tab, tabs.join()]);
  return (
    <div className="ticket-strip">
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
              const target = ref.current!.children[index] as HTMLElement;
              target.focus({ preventScroll: true });
              if (tabs[index] === tab) center(target);
              onPick(tabs[index]);
            }}>{labels[t]}</button>
        ))}
      </nav>
    </div>
  );
}
