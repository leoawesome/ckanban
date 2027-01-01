import { useState } from "react";
import { api, type Ticket } from "../lib/api";
import { byIdOf, mainTicketOf } from "../features/family/family";
import { toolCount } from "../features/family/familyActions";
import { DeleteWarnings } from "../features/ticket/DeleteTicketDialog";
import { COLUMNS } from "../features/board/columns";
import { formKey } from "../lib/drafts";
import { TrashIcon } from "./icons";
import { usePersistentState } from "../hooks/usePersistentState";
import { WaitingJobs, proposedCancel, useWaitingJobs } from "../features/schedules/WaitingJobs";

/**
 * Claude asked to delete tickets (propose_delete): runs can't delete, so the user's click does it, through the
 * same endpoint as the board's Delete. The jobs the tickets scheduled that still wait to run are listed (they keep
 * running unless "Also cancel these jobs" is ticked; Claude's cancelJobs only pre-ticks it). The outcome
 * ("Deleted …" / "Kept.") is remembered per card.
 */
export function DeleteCard({ slug, ticket, tickets, uuid, ids, reason, cancelJobs, outside, onDeleted, onError }: {
  slug: string;
  /** The ticket whose chat shows the card; none in a teammate's own chat (`outside`). */
  ticket?: Ticket;
  tickets: Ticket[];
  uuid: string;
  ids: string[];
  reason: string;
  /** Claude proposed cancelling their waiting jobs too (true: all; else job ids). */
  cancelJobs?: true | string[];
  /** In a teammate's chat the card is marked there. `result`: how it ended; `begin` takes the card for one press, `end` says
   *  which are gone (none: it is given back). */
  outside?: { result: string | null; keep: () => Promise<unknown>; begin: () => Promise<unknown>; end: (deleted: string[], summary: string) => Promise<unknown> };
  onDeleted?: () => void;
  onError: (msg: string) => void;
}) {
  const [own, setResult] = usePersistentState<string | null>(outside ? null : formKey(slug, ticket!.id, `delete-${uuid}`), () => null, (v) => !v, (v) => typeof v === "string");
  const result = outside?.result ?? own;
  const [busy, setBusy] = useState(false);
  const byId = byIdOf(tickets);
  const rows = [...new Set(ids)].map((id) => ({ id, t: id === ticket?.id ? ticket : byId.get(id) }));
  const selected = rows.flatMap((r) => (r.t ? [r.t] : []));
  // The server deletes a main ticket's tasks with it. Linked non-task tickets stay independent.
  const mains = new Set(selected.filter((t) => t.main).map((t) => t.id));
  const coveredBy = (t: Ticket) => {
    if (!t.tool) return;
    const main = t.mainTicket?.id ?? mainTicketOf(tickets, t.id)?.id ?? t.partOf;
    return main && mains.has(main) ? main : undefined;
  };
  // Keep this chat available if an earlier request fails.
  const host = ticket && (coveredBy(ticket) ?? ticket.id);
  const found = selected.filter((t) => !coveredBy(t)).sort((a, b) => Number(a.id === host) - Number(b.id === host));
  const hasTasks = found.some(toolCount);
  const gone = !result && !found.length;
  const waiting = useWaitingJobs(slug, found.map((t) => t.id), !result && !gone);
  const [cancelPick, setCancel] = useState<boolean | null>(null);
  const jobs = waiting.jobs ?? [];
  const cancel = cancelPick ?? proposedCancel(jobs, cancelJobs);
  const suggested = !!cancelJobs && cancelJobs !== true && jobs.some((j) => cancelJobs.includes(j.id)) && !proposedCancel(jobs, cancelJobs);
  const column = (t: Ticket) => COLUMNS.find((c) => c.id === t.status)?.label ?? t.status;

  const keep = () => {
    if (!outside) return setResult("Kept.");
    setBusy(true);
    outside.keep().catch((e: Error) => onError(e.message)).finally(() => setBusy(false));
  };
  const remove = async () => {
    setBusy(true);
    try {
      await outside?.begin();
    } catch (e) {
      setBusy(false);
      return onError((e as Error).message);
    }
    const deleted: string[] = [];
    // The whole list goes on each delete: the board cancels only the jobs of the ticket being deleted.
    const pick = cancel ? jobs.map((j) => j.id) : undefined;
    let cancelled = 0;
    let failure = "";
    try {
      for (const t of found) {
        const r = await api.deleteTicket(slug, t.id, pick);
        cancelled += r?.cancelledJobs.length ?? 0;
        deleted.push(t.id);
      }
    } catch (e) {
      failure = (e as Error).message;
      onError(failure);
    } finally {
      setBusy(false);
      const kept = jobs.length - cancelled;
      const after = !deleted.length || !jobs.length ? ""
        : cancelled ? ` Cancelled ${cancelled} job${cancelled === 1 ? "" : "s"}.` : ` ${kept} job${kept === 1 ? " still runs" : "s still run"}.`;
      const summary = deleted.length ? `Deleted ${deleted.join(", ")}.${after}` : "";
      const words = failure ? `Deletion stopped. ${failure} ${summary}` : summary;
      if (!outside) setResult(words);
      else await outside.end(deleted, words).catch((e: Error) => onError(e.message));
      if (host && deleted.includes(host)) onDeleted?.();
    }
  };

  return (
    <div className={`proposal delete-card${result || gone ? " done" : ""}`}>
      <div className="proposal-head">
        <span className="proposal-tag"><TrashIcon size={12} /> {hasTasks ? "Delete tickets and their tasks?" : rows.length > 1 ? `Delete ${rows.length} tickets?` : "Delete ticket?"}</span>
      </div>
      <ul className="delete-list">
        {rows.map(({ id, t }) => (
          <li key={id}>
            {t ? <><b>{t.title}{toolCount(t) > 0 && ` and its ${toolCount(t)} task${toolCount(t) === 1 ? "" : "s"}`}</b> <span className="muted small">{id} · {column(t)}</span>
              {!result && (coveredBy(t) ? <span className="small"> Included with {coveredBy(t)}.</span>
                : <div className="small"><DeleteWarnings ticket={t} /></div>)}</>
              : result ? <s className="muted small">{id}</s>
              : <span className="muted small">{id} · not on this board, skipped</span>}
          </li>
        ))}
      </ul>
      {!result && !gone && <div className="small">This can't be undone.</div>}
      {reason && <div className="muted small">Reason: {reason}</div>}
      {!result && !gone && <WaitingJobs state={waiting} many={found.length > 1 || hasTasks} cancel={cancel} onCancel={setCancel} suggested={suggested} />}
      <div className="proposal-actions">
        {result ? (
          result.startsWith("Deletion stopped.") ? <span className="small" role="alert">{result}</span>
            : <span className={`badge ${result === "Kept." ? "" : "ok"}`}>{result}</span>
        ) : gone ? (
          <span className="muted small">None of these tickets are on the board any more.</span>
        ) : (
          <>
            <button className="btn small" disabled={busy} onClick={keep}>Cancel</button>
            <button className="btn danger small" disabled={busy || waiting.jobs === null} onClick={remove}>{busy ? "Deleting…" : "Delete"}</button>
          </>
        )}
      </div>
    </div>
  );
}
