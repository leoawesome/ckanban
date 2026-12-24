import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Select } from "../../components/Select";
import { api, type Ticket } from "../../lib/api";

export type MoveTo = { boards: { slug: string; name: string }[]; onMove: (id: string, board: { slug: string; name: string }) => Promise<boolean> };

export function MoveBoardDialog({ slug, ticket, moveTo, onCancel, onMoved }: {
  slug: string;
  ticket: Ticket;
  moveTo: MoveTo;
  onCancel: () => void;
  onMoved: () => void;
}) {
  const [board, setBoard] = useState(moveTo.boards[0]?.slug);
  const status = useRef<HTMLParagraphElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [check, setCheck] = useState<{ reason: string | null } | "failed" | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.checkTicketMove(slug, ticket.id, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setCheck(result?.reason === null || (typeof result?.reason === "string" && result.reason.trim()) ? result : "failed");
      }
    }).catch(() => {
      if (!controller.signal.aborted) setCheck("failed");
    });
    return () => controller.abort();
  }, [slug, ticket.id, attempt]);

  const target = moveTo.boards.find(b => b.slug === board);
  const canMove = !!target && check !== "failed" && check?.reason === null;
  return (
    <ConfirmDialog title="Move to another board?" confirmLabel="Move ticket" busyLabel="Moving…" tone="primary" className="move-confirm"
      confirmDisabled={!canMove} onCancel={onCancel}
      onConfirm={async () => {
        if (!canMove) return;
        if (await moveTo.onMove(ticket.id, target)) onMoved();
        else onCancel();
      }}>
      <p role="status" ref={status} tabIndex={-1}>
        {!target ? "That board is no longer available. Close this dialog and choose again." : !check ? "Checking whether this ticket can move…"
          : check === "failed" ? "Couldn’t check whether this ticket can move." : check.reason}
      </p>
      {check === "failed" && <button className="btn" onClick={() => {
        status.current?.focus();
        setCheck(null);
        setAttempt(n => n + 1);
      }}>Retry</button>}
      {canMove && <>
        <p>Sends <b>{ticket.title}</b> to the Backlog of another board. The title, description, tags and how it starts come along; chat and comments stay behind, and it leaves this board.</p>
        <Select ariaLabel="Board to move to" value={target.slug} onChange={setBoard}
          className="block move-board" menuClassName="ticket-options"
          options={moveTo.boards.map((b) => ({ value: b.slug, label: b.name }))} />
      </>}
    </ConfirmDialog>
  );
}
