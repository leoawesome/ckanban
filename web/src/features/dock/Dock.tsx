import type { ReactNode } from "react";
import { Keys } from "../../components/KeyHint";
import { BoardIcon, ChatIcon, ClockIcon, GearIcon, MemoryIcon, MoonIcon, PlusIcon, TeamIcon } from "../../components/icons";

/** Where a dock button leads; `on` marks the place showing (a raised pill with its name). */
export interface DockPlace { id: "board" | "chat" | "schedules" | "team" | "memory" | "dreaming" | "settings"; label: string; on: boolean; onSelect: () => void; badge?: number; says?: string;
  /** Its key, shown in the tip: ["T"] or ["G", "then", "S"]. */
  keys: string[] }

const ICONS: Record<DockPlace["id"], () => ReactNode> = {
  board: () => <BoardIcon size={20} />,
  chat: () => <ChatIcon size={20} />,
  schedules: () => <ClockIcon size={20} />,
  team: () => <TeamIcon size={20} />,
  memory: () => <MemoryIcon size={20} />,
  dreaming: () => <MoonIcon size={20} />,
  settings: () => <GearIcon size={20} />,
};

/**
 * The desktop dock (phones use the labelled bottom bar): one icon per place, the one showing with its name, a separator,
 * then New ticket in the lime accent. Hover or focus names a place with its key and explains its red count. The last card scrolls
 * above the dock.
 */
export function Dock({ places, onNew }: { places: DockPlace[]; onNew?: () => void }) {
  return (
    <nav className="dock" aria-label="Places">
      {places.map((p) => (
        <button key={p.id} className={`dock-item dock-${p.id}${p.on ? " on" : ""}`} aria-current={p.on ? "page" : undefined}
          aria-label={p.says ? `${p.label}, ${p.says}` : p.label} onClick={() => p.onSelect()}>
          {ICONS[p.id]()}
          {p.on && <span className="dock-label">{p.label}</span>}
          {!!p.badge && <span className="dock-badge" aria-hidden>{p.badge > 99 ? "99+" : p.badge}</span>}
          {/* The place showing already has its name: its tip is there only to explain a count. */}
          {(!p.on || !!p.badge) && <span className="dock-tip" aria-hidden>{p.label}{!!p.badge && p.says && ` · ${p.says}`}<span className="dock-keys"><Keys keys={p.keys} /></span></span>}
        </button>
      ))}
      {onNew && <>
        <span className="dock-sep" aria-hidden />
        <button className="dock-item dock-new" aria-label="New ticket" aria-keyshortcuts="N" onClick={onNew}>
          <PlusIcon size={16} />
          <span className="dock-label">New ticket</span>
          <span className="dock-tip" aria-hidden>Press<kbd>N</kbd></span>
        </button>
      </>}
    </nav>
  );
}
