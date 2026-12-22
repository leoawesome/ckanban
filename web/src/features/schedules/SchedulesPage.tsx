import { useEffect, useState, type ComponentProps } from "react";
import type { Profile, Ticket } from "../../lib/api";
import { AutomationsDialog } from "./AutomationsDialog";
import { SchedulesDialog } from "./SchedulesDialog";
import { ALL_BOARDS, BoardSelect, useBoardCounts, useOtherBoards } from "./boards";
import { useRoutineEntry } from "./RoutinePage";

type Tab = "schedules" | "automations";
const TABS: { id: Tab; label: string }[] = [{ id: "schedules", label: "Schedules" }, { id: "automations", label: "Automations" }];

/**
 * The Schedules page: a Schedules and an Automations tab, and the board dropdown both share. It opens on the top bar's
 * board and never changes it; the chosen board (or All boards) stays while switching tabs and while a ticket is open.
 */
export function SchedulesPage({ tab, onTab, leave, onDirty, profile, boards, tickets, scheduleTick, jobTick, loopTick, link, onUnlink, onClose, onEnter, onOpenTicket, onOpenConnections }: {
  tab: Tab;
  onTab: (tab: Tab) => void;
  /** Runs it now, or after "Discard changes?" while an edit here is unsaved (onDirty). */
  leave: (go: () => void) => void;
  onDirty: (dirty: boolean) => void;
  profile: Profile;
  boards: Profile[];
  /** The top bar's board's tickets. */
  tickets: Ticket[];
  scheduleTick: number;
  jobTick: number;
  loopTick: number;
  /** What a chip, card or teammate opened the page on; always on the top bar's board. */
  link: { jobs: string | null; bot?: string; loop: string | null };
  onUnlink: () => void;
  onClose: () => void;
  onEnter: () => void;
  onOpenTicket: ComponentProps<typeof SchedulesDialog>["onOpenTicket"];
  onOpenConnections: () => void;
}) {
  const source = link.jobs ?? link.bot ?? link.loop;
  useRoutineEntry(profile.slug, `${tab}:${source ?? ""}`, onEnter);
  /** null: follow the top bar's board. */
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => { if (source) setChosen(null); }, [source]);
  const scope = chosen === ALL_BOARDS || boards.some(b => b.slug === chosen) ? chosen! : profile.slug;
  const counts = useBoardCounts(tab === "schedules" ? "schedules" : "loops");
  const other = useOtherBoards(profile.slug, scope);
  const pick = (to: string) => {
    if (to !== scope) leave(() => { onUnlink(); setChosen(to === profile.slug ? null : to); });
  };
  const head = <div className="routine-scope">
    <div className="segmented" role="group" aria-label="Kind">
      {TABS.map(t => <button key={t.id} type="button" className={t.id === tab ? "on" : ""} aria-pressed={t.id === tab}
        onClick={() => { if (t.id !== tab) onTab(t.id); }}>{t.label}</button>)}
    </div>
    <BoardSelect value={scope} boards={boards} counts={counts} onChange={pick} />
  </div>;
  const shared = { head, scope, profile, boards, tickets, onDirty, onClose, onOpenTicket };
  return tab === "schedules" ? (
    <SchedulesDialog key={scope} {...shared} routineBot={link.bot} scheduleTick={scheduleTick + other} jobTick={jobTick + other}
      jobFilter={link.jobs} onJobFilter={() => onUnlink()} />
  ) : (
    <AutomationsDialog key={scope} {...shared} refreshKey={loopTick + other} initialId={link.loop} onOpenConnections={onOpenConnections} />
  );
}
