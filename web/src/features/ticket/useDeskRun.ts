import { useState } from "react";
import { api, showTicket, type Ticket } from "../../lib/api";
import { waitsForHuddle } from "../board/cardState";
import { canResume, deskLocked } from "./deskLock";

export function useDeskRun(slug: string, ticket: Ticket, stopping: boolean, onError: (message: string) => void) {
  const [pending, setPending] = useState(false);
  const locked = deskLocked(ticket) || stopping || pending;
  const pause = !!ticket.running || (ticket.status === "in_progress" && !!ticket.slotWait &&
    !waitsForHuddle(ticket) && !!ticket.queued?.some(m => m.state === "queued"));
  const resume = canResume(ticket);
  const changeRun = async () => {
    if (pending || stopping) return;
    setPending(true);
    try {
      const next = await (resume ? api.deskResume : api.deskPause)(slug, ticket.id);
      showTicket(slug, next);
    } catch (e) {
      const message = (e as Error).message;
      onError(message);
      return message;
    } finally {
      setPending(false);
    }
  };
  return { pending, locked, pause, resume, changeRun };
}
