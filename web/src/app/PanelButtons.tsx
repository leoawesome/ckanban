import { GlobeIcon, TeamIcon, TerminalIcon, FolderIcon } from "../components/icons";
import { PANELS, type PanelId } from "./panelState";
import { teamButtonText } from "../features/huddle/huddleText";

const ICONS: Record<PanelId, () => JSX.Element> = {
  team: () => <TeamIcon size={16} />,
  terminal: () => <TerminalIcon size={16} />,
  files: () => <FolderIcon size={16} />,
};

/**
 * The top bar's icon buttons on computers, after Inbox and Alerts: Team, Terminal and Files each show their panel over
 * the board (one at a time; the open one is tinted, and its icon closes it), then Browsers opens its window. Hovering
 * or focusing one shows its name and key. Team carries its live huddle count (a dot for new lessons alone).
 */
export function PanelButtons({ open, board, onToggle, liveHuddles, learnedNew, onBrowsers, browsersTitle, skip = [] }: {
  /** Panels with a button elsewhere (Team is in the dock). */
  skip?: PanelId[];
  /** The panel showing; null: none. */
  open: PanelId | null;
  /** A board is shown (the panels need one). */
  board: boolean;
  onToggle: (id: PanelId) => void;
  liveHuddles: number;
  learnedNew: number;
  onBrowsers: () => void;
  browsersTitle: string;
}) {
  return (
    <div className="panel-icons" role="group" aria-label="Panels">
      {board && PANELS.filter((p) => !skip.includes(p.id)).map((p) => {
        const on = open === p.id;
        const team = p.id === "team" ? teamButtonText(liveHuddles, learnedNew) : null;
        // "Team, 1 huddle live": the name says what the badge shows.
        const name = team ? team.label : p.label;
        return (
          <button key={p.id} className={`panel-icon${on ? " on" : ""}`} aria-pressed={on} aria-label={name} data-panel-btn={p.id}
            onClick={() => onToggle(p.id)}>
            {ICONS[p.id]()}
            {team && liveHuddles > 0 && <span className="panel-badge" aria-hidden>{liveHuddles > 9 ? "9+" : liveHuddles}</span>}
            {team && !liveHuddles && learnedNew > 0 && <span className="panel-badge dot" aria-hidden />}
            <span className="panel-tip" aria-hidden>{name}<kbd>{p.keys}</kbd></span>
          </button>
        );
      })}
      <button className="panel-icon" onClick={onBrowsers} aria-label="Browsers" data-browsers-btn>
        <GlobeIcon size={16} />
        <span className="panel-tip panel-tip-end" aria-hidden>Browsers<span className="panel-tip-more">{browsersTitle}</span></span>
      </button>
    </div>
  );
}
