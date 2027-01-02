import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { MenuItem } from "./HeaderMenu";
import { TeamIcon, BoardIcon, ChatIcon, ChevronRightIcon, CloseIcon, InboxIcon, MenuIcon } from "../components/icons";
import { useBackEntry } from "./backEntry";
import { useAlertShuts, useFocusTrap, useLayer } from "../lib/layers";
import { useBackdropClose, useSwipeClose } from "../lib/sheet";
import { usePhone } from "../hooks/usePhone";
import { ThemePicker } from "./ThemePicker";

/** The pages both layouts share, "chat" (the Chat page, while it is on), and "ask": a teammate's full-screen chat on a phone, opened from Quick chats. */
export type PhoneTab = "board" | "chat" | "inbox" | "ask" | "team" | "memory" | "dreaming" | "settings" | "connections";
/** Each screen's name, for back buttons that return to it ("‹ Inbox"). */
export const PHONE_TAB_NAMES: Record<PhoneTab, string> = { board: "Board", chat: "Chat", inbox: "Inbox", ask: "Ask", team: "Team", memory: "Memory", dreaming: "Dreaming", settings: "Board settings", connections: "Connections" };

/** "7 waiting, 1 urgent": what the Inbox's badge means, after its name. Each ticket counts once. */
export function inboxSays(total: number, urgent: number): string | undefined {
  return total ? `${total} waiting${urgent ? `, ${urgent} urgent` : ""}` : undefined;
}

/** "2 new": what the count on Chat means, on the phone bar and in the icon column. */
export const chatSays = (fresh: number): string | undefined => (fresh ? `${fresh} new` : undefined);

/** "3 new lessons": what the count on Memory means. */
export const lessonsText = (n: number) => `${n} new ${n === 1 ? "lesson" : "lessons"}`;

/** "1 connection needs attention, 2 schedules failed and Claude is full": why the Menu tab shows its dot. */
export function menuTabSays(connections: number, scheduleFails: number, usage: string | null, lessons = 0, quickReply = false): string | undefined {
  const parts = [
    ...(connections ? [connections === 1 ? "1 connection needs attention" : `${connections} connections need attention`] : []),
    ...(scheduleFails ? [`${scheduleFails} ${scheduleFails === 1 ? "schedule" : "schedules"} failed`] : []),
    ...(usage ? [usage] : []),
    ...(quickReply ? ["new reply in Quick chats"] : []),
    ...(lessons ? [lessonsText(lessons)] : []),
  ];
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}

/**
 * The phone's bottom bar: four labelled places (Board, Inbox, Team, Menu), and Chat after Board while the Chat page is on. Search and New ticket sit in
 * the top bar; Quick chats opens the teammate picker in Menu.
 */
export function PhoneNav({ tab, onTab, urgent, inbox, onMenu, menuNews, teamNews, chat }: {
  /** The tab showing; null while a message's page covers them (none is marked current). */
  tab: PhoneTab | null;
  onTab: (t: PhoneTab) => void;
  /** How many of the Inbox's rows are urgent: its badge turns red. */
  urgent: number;
  /** The Inbox's rows: tickets that need the user on every board, and urgent alerts about no ticket. */
  inbox: number;
  onMenu: () => void;
  /** What in the Menu needs attention, in words (menuTabSays): shows the dot and joins the tab's name. */
  menuNews?: string;
  teamNews?: string;
  /** The Chat page's new lines; undefined while the page is off (no tab). */
  chat?: number;
}) {
  // The badge and dot are decoration: each button's name says what they mean ("Inbox, 7 waiting, 1 urgent").
  const item = (label: string, icon: ReactNode, on: boolean, onClick: () => void, badge?: ReactNode, says?: string) => (
    <button className={`pn-item${on ? " on" : ""}`} aria-current={on ? "page" : undefined} onClick={onClick}
      aria-label={says ? `${label}, ${says}` : undefined}>
      <span className="pn-icon" aria-hidden>{icon}{badge}</span>
      <span className="pn-label">{label}</span>
    </button>
  );
  // Short screens pin Save and other footers just above the bar: publish its height as --phone-nav-h (styles.css).
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--phone-nav-h", `${el.offsetHeight}px`);
    set();
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(set) : null;
    watch?.observe(el);
    return () => { watch?.disconnect(); root.style.removeProperty("--phone-nav-h"); };
  }, []);
  return (
    <nav ref={nav} className="phone-nav" aria-label="Sections">
      {item("Board", <BoardIcon size={20} />, tab === "board", () => onTab("board"))}
      {chat !== undefined && item("Chat", <ChatIcon size={20} />, tab === "chat", () => onTab("chat"),
        chat > 0 && <span className="pn-badge">{chat > 99 ? "99+" : chat}</span>, chatSays(chat))}
      {item("Inbox", <InboxIcon size={20} />, tab === "inbox", () => onTab("inbox"),
        inbox > 0 && <span className={`pn-badge${urgent > 0 ? " urgent" : ""}`}>{inbox > 99 ? "99+" : inbox}</span>,
        inboxSays(inbox, urgent))}
      {item("Team", <TeamIcon size={20} />, tab === "team", () => onTab("team"), teamNews && <span className="pn-dot" />, teamNews)}
      {item("Menu", <MenuIcon size={20} />, false, onMenu, menuNews && <span className="pn-dot" />, menuNews)}
    </nav>
  );
}

type SheetProps = {
  items: MenuItem[];
  footer?: string | null;
  onClose: () => void;
};

/** The phone's bottom sheet of actions (a chat's or huddle's ⋯, Add…). `children` replaces the plain list (PhoneMenu). */
export function MoreSheet({ items, footer, onClose, label, children }: SheetProps & {
  label: string;
  children?: ReactNode;
}) {
  // A dialog like Modal.tsx: focus moves in and returns, Tab stays inside, Esc, a swipe down and the phone's Back close
  // it. An item closes the sheet and opens its dialog in the same moment: the dialog takes over the sheet's Back entry.
  const box = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  useLayer(onClose);
  useBackEntry(phone, onClose);
  useAlertShuts(onClose);
  useFocusTrap(box, true);
  const swipe = useSwipeClose(box, onClose);
  const backdrop = useBackdropClose(onClose);
  const row = (it: MenuItem) => it.off ? (
    <button key={it.label} className="sheet-item" aria-disabled="true" title={it.off}>
      <span className="sheet-icon" aria-hidden>{it.icon}</span>
      <span className="sheet-label"><span className="sheet-off-label">{it.label}</span><small className="sheet-off">{it.off}</small></span>
    </button>
  ) : (
    <button key={it.label} className={`sheet-item${it.danger ? " danger" : ""}`} title={it.title}
      onClick={() => { onClose(); it.onSelect(); }}>
      <span className="sheet-icon" aria-hidden>{it.icon}</span><span className="sheet-label">{it.sub ? <><span>{it.label}</span><small className="sheet-off">{it.sub}</small></> : it.label}</span>{it.badge}
    </button>
  );
  return (
    <div className="sheet-wrap" {...backdrop}>
      <div ref={box} className={children ? "sheet phone-menu" : "sheet"} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} {...swipe}>
        <span className="sheet-grip" aria-hidden />
        <div className="sheet-head">
          <span className="sheet-title">{label}</span>
          <button className="icon-btn sheet-close" aria-label="Close" onClick={onClose}><CloseIcon size={16} /></button>
        </div>
        {children ?? items.map(row)}
        {footer && <div className="sheet-foot muted small">{footer}</div>}
      </div>
    </div>
  );
}

/** Menu's items in order: the tiles, then the rows under Settings (the theme picker sits before the last one). */
export const PHONE_MENU_TILES = ["Terminal", "Files", "Schedules", "Memory", "Dreaming", "Connections", "Sent messages", "Browser"];
export const PHONE_MENU_ROWS = ["Board settings", "Notifications", "Report a bug"];

/** The bottom bar's Menu: plan usage on top, then tiles, settings and the version. An item missing from `items` (no board open) is left out. */
export function PhoneMenu({ items, footer, onClose, usage }: SheetProps & { usage: ReactNode }) {
  const button = (label: string, tile: boolean) => {
    const item = items.find((it) => it.label === label);
    return item && (
      <button key={label} className="sheet-item" title={item.title} onClick={() => { onClose(); item.onSelect(); }}>
        <span className="sheet-icon" aria-hidden>{item.icon}</span>
        <span className="sheet-label">{label}</span>{item.badge}
        {!tile && <ChevronRightIcon aria-hidden />}
      </button>
    );
  };
  return (
    <MoreSheet items={[]} onClose={onClose} label="Menu">
      <div className="menu-content">
        {usage}
        <div className="menu-tiles">{PHONE_MENU_TILES.map((l) => button(l, true))}</div>
        {button("Quick chats", false)}
        <h4>Settings</h4>
        <div className="menu-rows">
          {PHONE_MENU_ROWS.slice(0, -1).map((l) => button(l, false))}
          <ThemePicker />
          {PHONE_MENU_ROWS.slice(-1).map((l) => button(l, false))}
        </div>
        {footer && <div className="sheet-foot muted small">{footer}</div>}
      </div>
    </MoreSheet>
  );
}
