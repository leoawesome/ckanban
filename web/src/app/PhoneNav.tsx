import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useWantUsage } from "../hooks/useProviders";
import type { MenuItem } from "./HeaderMenu";
import { BoardIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, InboxIcon, MoreIcon } from "../components/icons";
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
 * Bottom tab bar on phones (≤720px): Board · Inbox · More. The board is home. Inbox holds urgent alerts and the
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
      {/* Team opens from More, so More is the current tab while Team shows. */}
      {item("More", <MoreIcon size={20} />, tab === "team", onMore, moreAlert && <span className="pn-dot" />,
        moreAlert ? moreSays ?? "something needs attention" : undefined)}
    </nav>
  );
}

type SheetProps = {
  items: MenuItem[];
  footer?: string | null;
  onClose: () => void;
};

export function MoreSheet({ items, footer, onClose, label = "More", children, onBack }: SheetProps & {
  label?: string;
  children?: ReactNode;
  onBack?: () => void;
}) {
  // A dialog like Modal.tsx: focus moves in and returns, Tab stays inside, Esc, a swipe down and the phone's Back close
  // it. An item closes the sheet and opens its dialog in the same moment: the dialog takes over the sheet's Back entry.
  const box = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  useLayer(onBack ?? onClose);
  useBackEntry(phone, onClose);
  useBackEntry(phone && !!onBack, onBack ?? onClose);
  useFocusTrap(box, true);
  const swipe = useSwipeClose(box, onClose);
  const backdrop = useBackdropClose(onClose);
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
      <div ref={box} className={children ? "sheet phone-more" : "sheet"} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} {...swipe}>
        <span className="sheet-grip" aria-hidden />
        <div className="sheet-head">
          {onBack && <button autoFocus className="icon-btn sheet-close" aria-label="Back to More" onClick={onBack}><ChevronLeftIcon /></button>}
          <span className="sheet-title">{label}</span>
          <button className="icon-btn sheet-close" aria-label="Close" onClick={onClose}><CloseIcon size={16} /></button>
        </div>
        {children ?? items.map(row)}
        {footer && <div className="sheet-foot muted small">{footer}</div>}
      </div>
    </div>
  );
}

type PhoneMoreProps = SheetProps & {
  scheduleFails: number;
  connections: number;
  accounts: number | null;
  runs: number | null;
  warning: string | null;
  startUsage: boolean;
  usage: ReactNode;
  bottom: ReactNode;
};

export function PhoneMore({ items, footer, onClose, scheduleFails, connections, accounts, runs, warning, startUsage, usage, bottom }: PhoneMoreProps) {
  useWantUsage();
  const [detail, setDetail] = useState(startUsage);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef<number | null>(startUsage ? 0 : null);
  const link = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!scroll.current || position.current === null) return;
    scroll.current.scrollTop = detail ? 0 : position.current;
    if (!detail) link.current?.focus({ preventScroll: true });
  }, [detail]);

  // Only the bottom navigation uses groups. Alerts live in Inbox and keyboard shortcuts are desktop only.
  const summary = [
    accounts !== null && `${accounts} account${accounts === 1 ? "" : "s"}`,
    runs !== null && `${runs} run${runs === 1 ? "" : "s"}`,
  ].filter(Boolean).join(" · ");
  const destinations = new Map(items.map((item) => [item.label, item]));
  const buttons = (names: string[], tile = false) => names.map((name) => {
    const item = destinations.get(name);
    return item && (
      <button key={name} className="sheet-item" title={item.title} onClick={() => { onClose(); item.onSelect(); }}>
        {tile && <span className="sheet-icon" aria-hidden>{item.icon}</span>}
        <span className="sheet-label">{name}</span>{item.badge}
        {!tile && <ChevronRightIcon aria-hidden />}
      </button>
    );
  });
  const issues = [...(scheduleFails ? ["Schedules"] : []), ...(connections ? ["Connections"] : [])];
  return (
    <MoreSheet items={[]} onClose={onClose} label={detail ? "Plan usage" : "More"}
      onBack={detail ? () => setDetail(false) : undefined}>
      <div className="more-content" ref={scroll}>
        {detail ? usage : <>
          <div className="more-grid">
            {buttons(["Team", "Board settings", "Search", "Files", "Terminal", "Browsers"], true)}
          </div>
          {issues.length > 0 && <><h3>Needs attention</h3>{buttons(issues)}</>}
          <button ref={link} className="sheet-item more-usage" onClick={() => {
            position.current = scroll.current?.scrollTop ?? 0;
            setDetail(true);
          }}>
            <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden>
              <path d="M5 19v-5m7 5V5m7 14V9" />
            </svg>
            <span className="sheet-label">Plan usage
              {summary && <small>{summary}</small>}
              {warning && <small className="need-chip">{warning}</small>}
            </span>
            <ChevronRightIcon aria-hidden />
          </button>
          <h3>Board tools</h3>
          {buttons(["Schedules", "Automations", "Notifications", "Looks", "Snippets", "Devices", "Connections"].filter((n) => !issues.includes(n)))}
          <h3>Chat</h3>
          {buttons(["Chat with…", "Choose floating chats…"])}
          <h3>Access and help</h3>
          {buttons(["Phone access", "Report a bug"])}
          {bottom}
          {footer && <div className="sheet-foot muted small">{footer}</div>}
        </>}
      </div>
    </MoreSheet>
  );
}
