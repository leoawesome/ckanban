interface DeskRun {
  status: string;
  running?: boolean;
  desk?: { state: string } | null;
  ticketPaused?: boolean;
  outcome?: string | null;
}

// A paused family plan says nothing about this ticket's own chat run.
export function deskLocked(ticket: DeskRun) {
  return !!ticket.running || ticket.status === "in_progress" || ticket.desk?.state === "working";
}

// Pause saves the stopped outcome. The column can still be Review or Planning.
export function canResume(ticket: DeskRun) {
  return !!(ticket.ticketPaused || ticket.outcome === "stopped") && !deskLocked(ticket) && ticket.status !== "done";
}
