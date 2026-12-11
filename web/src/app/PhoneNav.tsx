import { useRef, useState, type ReactNode } from "react";
import type { MenuItem } from "./HeaderMenu";
import { BoardIcon, ChatIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, InboxIcon, MoreIcon } from "../components/icons";
import { useBackEntry } from "./backEntry";
import { useFocusTrap, useLayer } from "../lib/layers";
import { useBackdropClose, useSwipeClose } from "../lib/sheet";
import { usePhone } from "../hooks/usePhone";

/** The screens the bottom bar switches between. Team has no tab: it opens from the More sheet (its first item). */
export type PhoneTab = "board" | "inbox" | "ask" | "team";
/** Each screen's name, for back buttons that return to it ("‹ Inbox"). */
export const PHONE_TAB_NAMES: Record<PhoneTab, string> = { board: "Board", inbox: "Inbox", ask: "Ask", team: "Team" };

/** "Inbox, 2 urgent alerts and 5 tickets need you": the Inbox tab's name with its badge spelled out. */
export function inboxTabSays(alerts: number, tickets: number): string | undefined {
  const parts = [
    ...(alerts ? [`${alerts} urgent ${alerts === 1 ? "alert" : "alerts"}`] : []),
    ...(tickets ? [`${tickets} ${tickets === 1 ? "ticket needs" : "tickets need"} you`] : []),
  ];
  return parts.length ? parts.join(" and ") : undefined;
}

/**
 * Bottom tab bar on phones (≤720px): Board · Inbox · Ask · More. The board is home. Inbox holds urgent alerts and the
 * tickets that need you (InboxPage.tsx); its number is both together, red while an urgent alert waits. Team and the
 * rest are in More, whose dot lights for live huddles, new lessons or anything else there that needs attention.
 */
export function PhoneNav({ tab, onTab, alerts, inbox, onMore, moreAlert, moreSays }: {
  /** The tab showing; null while Alerts or a message page covers them (none is marked current). */
  tab: PhoneTab | null;
  onTab: (t: PhoneTab) => void;
  /** Urgent alerts waiting on the user. */
  alerts: number;
  /** Tickets that need the user, on every board. */
  inbox: number;
  onMore: () => void;
  moreAlert: boolean;
  /** What the More dot means, for screen readers. */
  moreSays?: string;
}) {
  // The badge and dot are decoration: each button's name says what they mean ("Inbox, 2 urgent alerts").
  const item = (label: string, icon: ReactNode, on: boolean, onClick: () => void, badge?: ReactNode, says?: string) => (
    <button className={`pn-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined} onClick={onClick}
      aria-label={says ? `${label}, ${says}` : undefined}>
      <span className="pn-icon" aria-hidden>{icon}{badge}</span>
      <span className="pn-label">{label}</span>
    </button>
  );
  const total = alerts + inbox;
  return (
    <nav className="phone-nav" aria-label="Sections">
      {item("Board", <BoardIcon size={20} />, tab === "board", () => onTab("board"))}
      {item("Inbox", <InboxIcon size={20} />, tab === "inbox", () => onTab("inbox"),
        total > 0 && <span className={`pn-badge${alerts > 0 ? " urgent" : ""}`}>{total > 99 ? "99+" : total}</span>,
        inboxTabSays(alerts, inbox))}
      {item("Ask", <ChatIcon size={20} />, tab === "ask", () => onTab("ask"))}
      {/* Team opens from More, so More is the current tab while Team shows. */}
      {item("More", <MoreIcon size={20} />, tab === "team", onMore, moreAlert && <span className="pn-dot" />,
        moreAlert ? moreSays ?? "something needs attention" : undefined)}
    </nav>
  );
}

/**
 * More: the header menu as a bottom sheet, plus whatever the phone top bar has no room for. A title row with a close
 * button on top; items marked `rare` fold under "More tools" (open by itself when one of them has a badge).
 */
export function MoreSheet({ items, rare = [], footer, onClose, label = "More", top, bottom }: {
  items: MenuItem[];
  /** Used now and then: folded under "More tools". */
  rare?: MenuItem[];
  footer?: string | null;
  onClose: () => void;
  label?: string;
  /** Shown above the items (the phone More sheet's usage box). */
  top?: ReactNode;
  /** Shown below the items, above the footer (the theme choice). */
  bottom?: ReactNode;
}) {
  // A dialog like Modal.tsx: focus moves in and returns, Tab stays inside, Esc, a swipe down and the phone's Back close
  // it. An item closes the sheet and opens its dialog in the same moment: the dialog takes over the sheet's Back entry.
  const box = useRef<HTMLDivElement>(null);
  useLayer(onClose);
  useBackEntry(usePhone(), onClose);
  useFocusTrap(box, true);
  const swipe = useSwipeClose(box, onClose);
  const backdrop = useBackdropClose(onClose);
  const [tools, setTools] = useState(false);
  const row = (it: MenuItem) => it.off ? (
    <button key={it.label} className={`sheet-item${it.separator ? " sep" : ""}`} aria-disabled="true" title={it.off}>
      <span className="sheet-icon" aria-hidden>{it.icon}</span>
      <span className="sheet-label"><span className="sheet-off-label">{it.label}</span><small className="sheet-off">{it.off}</small></span>
    </button>
  ) : (
    <button key={it.label} className={`sheet-item${it.separator ? " sep" : ""}${it.danger ? " danger" : ""}`} title={it.title}
      onClick={() => { onClose(); it.onSelect(); }}>
      <span className="sheet-icon" aria-hidden>{it.icon}</span><span className="sheet-label">{it.label}</span>{it.badge}
    </button>
  );
  return (
    <div className="sheet-wrap" {...backdrop}>
      <div ref={box} className="sheet" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} {...swipe}>
        <span className="sheet-grip" aria-hidden />
        <div className="sheet-head">
          <span className="sheet-title">{label}</span>
          <button className="icon-btn sheet-close" aria-label="Close" onClick={onClose}><CloseIcon size={16} /></button>
        </div>
        {top}
        {items.map(row)}
        {rare.length > 0 && (
          <>
            <button className="sheet-item sheet-fold" aria-expanded={tools} onClick={() => setTools((v) => !v)}>
              <span className="sheet-icon" aria-hidden>{tools ? <ChevronDownIcon /> : <ChevronRightIcon />}</span>
              <span className="sheet-label">More tools</span>
              {!tools && <span className="muted small sheet-fold-names">{rare.map((i) => i.label).slice(0, 3).join(", ")}…</span>}
            </button>
            {tools && <div className="sheet-group">{rare.map(row)}</div>}
          </>
        )}
        {bottom}
        {footer && <div className="sheet-foot muted small">{footer}</div>}
      </div>
    </div>
  );
}
