import type { ReactNode, SyntheticEvent } from "react";
import { Keys } from "../../components/KeyHint";
import { ActivityIcon, BoardIcon, ChatIcon, ClockIcon, GearIcon, InboxIcon, MemoryIcon, MoonIcon, PlusIcon, TeamIcon, WindowIcon } from "../../components/icons";

/** A button of the column. */
export interface RailPlace { id: "board" | "activity" | "chat" | "schedules" | "team" | "memory" | "dreaming" | "settings" | "inbox" | "browser"; label: string; onSelect: () => void;
  /** The page showing: a soft tint. */
  on?: boolean;
  /** A button that switches something on and off (Browser). */
  pressed?: boolean;
  badge?: number;
  /** Use a neutral badge for news and non-urgent waiting counts. */
  calm?: boolean;
  /** What the count means, for the name. Given without a badge where the page itself shows the number. */
  says?: string;
  /** Its key, shown in the tip: ["T"] or ["G", "then", "S"]. */
  keys?: string[] }

const ICONS: Record<RailPlace["id"], () => ReactNode> = {
  activity: () => <ActivityIcon size={20} />,
  board: () => <BoardIcon size={20} />,
  chat: () => <ChatIcon size={20} />,
  schedules: () => <ClockIcon size={20} />,
  team: () => <TeamIcon size={20} />,
  memory: () => <MemoryIcon size={20} />,
  dreaming: () => <MoonIcon size={20} />,
  settings: () => <GearIcon size={20} />,
  inbox: () => <InboxIcon size={20} />,
  browser: () => <WindowIcon size={20} />,
};

const Tip = ({ children, keys }: { children: ReactNode; keys?: string[] }) => (
  <span className="rail-tip" aria-hidden>{children}{keys && <span className="rail-keys"><Keys keys={keys} /></span>}</span>
);

function RailButton({ place: p }: { place: RailPlace }) {
  return (
    <button type="button" className={`rail-item rail-${p.id}${p.on || p.pressed ? " on" : ""}`} aria-current={p.on ? "page" : undefined} aria-pressed={p.pressed}
      aria-label={p.says ? `${p.label}, ${p.says}` : p.label} data-browser-button={p.id === "browser" || undefined} onClick={() => p.onSelect()}>
      {ICONS[p.id]()}
      {!!p.badge && <span className={`rail-badge${p.calm ? " calm" : ""}`} aria-hidden>{p.badge > 99 ? "99+" : p.badge}</span>}
      <Tip keys={p.keys}>{p.label}{p.says && ` · ${p.says}`}</Tip>
    </button>
  );
}

/** The column scrolls in a low window and would cut its tips off, so they are fixed to the window: at the height of their icon. */
const aim = (el: Element | null | undefined) => {
  if (!(el instanceof HTMLElement)) return;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--tip-y", `${r.top + r.height / 2}px`);
};
const onItem = (e: SyntheticEvent) => aim((e.target as Element).closest?.(".rail-item, .rail-more"));

/**
 * The computer's page buttons: a column of icons at the window's left edge on every page (phones use the labelled bottom
 * bar). Hover or focus names a place with its key and says what its count means. `tools` and `more`: what the Chat page has
 * no other place for while its teammates aren't on screen (Browser and the ⋯ menu), above Board settings.
 */
export function Rail({ places, settings, onNew, tools = [], more }: {
  places: RailPlace[]; settings: RailPlace; onNew: () => void; tools?: RailPlace[]; more?: ReactNode;
}) {
  return (
    <nav className="rail" aria-label="Places" onPointerOver={onItem} onFocus={onItem}
      onScroll={(e) => e.currentTarget.querySelectorAll(":is(.rail-item, .rail-more):is(:hover, :focus-within)").forEach(aim)}>
      {places.map((p) => <RailButton key={p.id} place={p} />)}
      <span className="rail-sep" aria-hidden />
      <button type="button" className="rail-item rail-new" aria-label="New ticket" aria-keyshortcuts="N" onClick={onNew}>
        <PlusIcon size={20} />
        <Tip keys={["N"]}>New ticket</Tip>
      </button>
      <span className="rail-gap" aria-hidden />
      {tools.map((p) => <RailButton key={p.id} place={p} />)}
      {more && <div className="rail-more">{more}<Tip>More</Tip></div>}
      {(tools.length > 0 || more) && <span className="rail-sep" aria-hidden />}
      <RailButton place={settings} />
    </nav>
  );
}
