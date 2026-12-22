import type { ComponentProps } from "react";
import type { Profile, Ticket } from "../../lib/api";
import { AutomationsDialog } from "./AutomationsDialog";
import { SchedulesDialog } from "./SchedulesDialog";
import { ALL_BOARDS, useOtherBoards } from "./boards";
import { useRoutineEntry } from "./RoutinePage";

type Tab = "schedules" | "automations";
const TABS: { id: Tab; label: string }[] = [{ id: "schedules", label: "Schedules" }, { id: "automations", label: "Automations" }];

/**
 * The Schedules page: a Schedules and an Automations tab, whose names are the page's only title. The top bar's dropdown
 * (app/BoardPicker.tsx) says whose items it shows: that board's, or with `all` every board's, grouped by board.
 */
export function SchedulesPage({ tab, onTab, onDirty, all, profile, boards, tickets, scheduleTick, jobTick, loopTick, link, onUnlink, onEnter, onOpenTicket, onOpenConnections }: {
  tab: Tab;
  onTab: (tab: Tab) => void;
  /** Whether an edit here is unsaved. */
  onDirty: (dirty: boolean) => void;
  all: boolean;
  /** The app's board (the top bar's, unless `all`). */
  profile: Profile;
  boards: Profile[];
  /** The app's board's tickets. */
  tickets: Ticket[];
  scheduleTick: number;
  jobTick: number;
  loopTick: number;
  /** What a chip, card or teammate opened the page on; always on the app's board. */
  link: { jobs: string | null; bot?: string; loop: string | null };
  onUnlink: () => void;
  onEnter: () => void;
  onOpenTicket: ComponentProps<typeof SchedulesDialog>["onOpenTicket"];
  onOpenConnections: () => void;
}) {
  const source = link.jobs ?? link.bot ?? link.loop;
  useRoutineEntry(profile.slug, `${tab}:${source ?? ""}`, onEnter);
  const scope = all ? ALL_BOARDS : profile.slug;
  const other = useOtherBoards(profile.slug, scope);
  const head = <div className="segmented" role="group" aria-label="Kind">
    {TABS.map(t => <button key={t.id} type="button" className={t.id === tab ? "on" : ""} aria-pressed={t.id === tab}
      onClick={() => { if (t.id !== tab) onTab(t.id); }}>{t.label}</button>)}
  </div>;
  const shared = { head, scope, profile, boards, tickets, onDirty, onOpenTicket };
  return tab === "schedules" ? (
    <SchedulesDialog key={scope} {...shared} routineBot={link.bot} scheduleTick={scheduleTick + other} jobTick={jobTick + other}
      jobFilter={link.jobs} onJobFilter={() => onUnlink()} />
  ) : (
    <AutomationsDialog key={scope} {...shared} refreshKey={loopTick + other} initialId={link.loop} onOpenConnections={onOpenConnections} />
  );
}
