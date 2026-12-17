import { useDeskName } from "./DeskName";
import { useState } from "react";
import { api, type Ticket } from "../../lib/api";
import { toast } from "../../components/toast";

/** "Resolve conflicts" next to a PR's conflict chip: asks the ticket's Claude to rebase onto the base branch and push. */
export function ResolveConflicts({ slug, ticket, onError }: { slug: string; ticket: Ticket; onError: (msg: string) => void }) {
  const { who, Who } = useDeskName();
  const [busy, setBusy] = useState(false);
  const running = !!ticket.running || ticket.status === "in_progress";
  const click = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setBusy(true);
    try {
      await api.prResolveConflicts(slug, ticket.id);
      toast(`Asked ${who} to resolve the conflicts.`);
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className="btn primary small" disabled={busy || running} onClick={click}
      onKeyDown={(e) => e.stopPropagation()}
      title={running ? `${Who} is already working on this ticket` : `Ask ${who} to rebase onto the base branch, resolve the conflicts, run the checks and push`}>
      {busy ? "Sending…" : "Resolve conflicts"}
    </button>
  );
}
