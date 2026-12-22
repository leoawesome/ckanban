import { GlobeIcon, TerminalIcon, FolderIcon } from "../components/icons";
import { PANELS, type PanelId } from "./panelState";

const ICONS: Record<PanelId, () => JSX.Element> = {
  terminal: () => <TerminalIcon size={16} />,
  files: () => <FolderIcon size={16} />,
};

/**
 * The top bar's icon buttons on computers, after Inbox and Alerts: Terminal and Files each show their panel over the
 * board (one at a time; the open one is tinted, and its icon closes it), then Browsers opens its window. Hovering or
 * focusing one shows its name and key.
 */
export function PanelButtons({ open, board, onToggle, onBrowsers, browsersTitle }: {
  /** The panel showing; null: none. */
  open: PanelId | null;
  /** A board is shown (the panels need one). */
  board: boolean;
  onToggle: (id: PanelId) => void;
  onBrowsers: () => void;
  browsersTitle: string;
}) {
  return (
    <div className="panel-icons" role="group" aria-label="Panels">
      {board && PANELS.map((p) => (
        <button key={p.id} className={`panel-icon${open === p.id ? " on" : ""}`} aria-pressed={open === p.id} aria-label={p.label} data-panel-btn={p.id}
          onClick={() => onToggle(p.id)}>
          {ICONS[p.id]()}
          <span className="panel-tip" aria-hidden>{p.label}<kbd>{p.keys}</kbd></span>
        </button>
      ))}
      <button className="panel-icon" onClick={onBrowsers} aria-label="Browsers" data-browsers-btn>
        <GlobeIcon size={16} />
        <span className="panel-tip panel-tip-end" aria-hidden>Browsers<span className="panel-tip-more">{browsersTitle}</span></span>
      </button>
    </div>
  );
}
