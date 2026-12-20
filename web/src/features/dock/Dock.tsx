import type { ReactNode } from "react";
import { BoardIcon, ClockIcon, GearIcon, PlusIcon, TeamIcon } from "../../components/icons";

/** Where a dock button leads; `on` marks the place showing (its lime dot). */
export interface DockPlace { id: "board" | "schedules" | "team" | "memory" | "settings"; label: string; keys?: string; on: boolean; onSelect: () => void; badge?: number; says?: string }

const MemoryIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
  </svg>
);
const ICONS: Record<DockPlace["id"], () => ReactNode> = {
  board: () => <BoardIcon size={20} />,
  schedules: () => <ClockIcon size={20} />,
  team: () => <TeamIcon size={20} />,
  memory: () => <MemoryIcon />,
  settings: () => <GearIcon size={20} />,
};

/**
 * The desktop dock (phones use the labelled bottom bar): one soft tile per place, a separator, then New ticket in the
 * lime accent. Hover or focus shows the name; the Board tile carries the red count of cards that need you. The board
 * keeps room under itself for the dock (styles.css --dock-room), so it never covers a tile.
 */
export function Dock({ places, onNew }: { places: DockPlace[]; onNew?: () => void }) {
  return (
    <nav className="dock" aria-label="Places">
      {places.map((p) => (
        <button key={p.id} className={`dock-item dock-${p.id}${p.on ? " on" : ""}`} aria-current={p.on ? "page" : undefined}
          aria-label={p.says ? `${p.label}, ${p.says}` : p.label} onClick={() => p.onSelect()}>
          {ICONS[p.id]()}
          {!!p.badge && <span className="dock-badge" aria-hidden>{p.badge > 99 ? "99+" : p.badge}</span>}
          <span className="dock-tip" aria-hidden>{p.label}{p.keys && <kbd>{p.keys}</kbd>}</span>
        </button>
      ))}
      {onNew && <>
        <span className="dock-sep" aria-hidden />
        <button className="dock-item dock-new" aria-label="New ticket" aria-keyshortcuts="N" onClick={onNew}>
          <PlusIcon size={20} />
          <span className="dock-tip" aria-hidden>New ticket<kbd>N</kbd></span>
        </button>
      </>}
    </nav>
  );
}
