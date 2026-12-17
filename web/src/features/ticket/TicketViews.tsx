import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { DrawerTab } from "../../app/keynav";

export function TicketViews({ tab, tabs, labels, onPick }: {
  tab: DrawerTab; tabs: DrawerTab[]; labels: Record<DrawerTab, ReactNode>;
  onPick: (tab: DrawerTab) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const strip = ref.current!;
    const update = () => strip.classList.toggle("more-right", strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
    const reveal = () => {
      const selected = strip.querySelector<HTMLElement>(".active");
      if (!selected) return;
      const bounds = strip.getBoundingClientRect(), box = selected.getBoundingClientRect();
      if (box.left < bounds.left) strip.scrollLeft += box.left - bounds.left;
      else if (box.right > bounds.right) strip.scrollLeft += box.right - bounds.right;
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
    <nav ref={ref} className="tabs" role="tablist" aria-label="Ticket">
      {tabs.map((t, i) => (
        <button key={t} id={`ticket-tab-${t}`} role="tab" aria-selected={tab === t} aria-controls="ticket-tabpanel"
          className={tab === t ? "active" : ""} tabIndex={tab === t ? 0 : -1} onClick={() => onPick(t)}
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
  );
}
