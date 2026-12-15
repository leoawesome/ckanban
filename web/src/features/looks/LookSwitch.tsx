// The look switch (mockup i-looks.html): Board and the other look this device used last, side by side, and a Looks
// button that opens the list. Before any other look is picked only the Looks button shows. On a computer it sits in the
// top bar beside the board picker; on a phone the switch is a row over the board (only once another look was picked)
// and Looks is in the More sheet.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { Ticket } from "../../lib/api";
import { BUILTIN_LOOKS } from "./builtin";
import { LooksDialog } from "./LooksDialog";
import { BOARD, parseKey, pickLook, useLookChoice } from "./lookChoice";

/** Looks: a board drawn another way (three cards in a frame with a spark). */
export const LooksIcon = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false" className="icon">
    <rect x="1.8" y="3" width="12.4" height="10" rx="2" /><path d="M5.6 3v10M10.4 3v5" /><path d="M12.3 10.2v2.2M11.2 11.3h2.2" />
  </svg>
);

/** The other look's name: a built-in one's from the app, a user's as saved when it was picked. */
function otherName(key: string, saved: string): string {
  const k = parseKey(key);
  if (k.source === "builtin") return BUILTIN_LOOKS.find((l) => l.id === k.id)?.name ?? (saved || k.id);
  if (k.source === "user") return saved || k.id;
  return "Board";
}

/** The Looks list's open state and its dialog, for App: put `dialog` anywhere, call `openList` from any button.
 *  `board`, `tickets` and `onOpenTicket`: the board in view, for New look and the looks Claude is making.
 *  `boardName` and `onOpenTicketOn`: for look tickets this browser started on other boards. */
export function useLooksList(board?: string, tickets?: Ticket[], onOpenTicket?: (id: string) => void, boardName?: string,
  onOpenTicketOn?: (board: string, id: string) => void): { openList: () => void; dialog: ReactNode } {
  const [open, setOpen] = useState(false);
  const { use } = useLookChoice();
  const openList = useCallback(() => setOpen(true), []);
  const dialog = useMemo(() => (open
    ? <LooksDialog current={use} onClose={() => setOpen(false)} board={board} boardName={boardName} tickets={tickets} onOpenTicket={onOpenTicket}
      onOpenTicketOn={onOpenTicketOn} />
    : null), [open, use, board, boardName, tickets, onOpenTicket, onOpenTicketOn]);
  return { openList, dialog };
}

export function LookSwitch({ onOpenList, phone = false }: { onOpenList: () => void; phone?: boolean }) {
  const { use, other, otherName: saved } = useLookChoice();
  const second = use !== BOARD ? use : other;
  if (phone && !second) return null;
  return (
    <div className={`look-switch${phone ? " look-switch-row" : ""}`}>
      {second && (
        <div className="segmented look-seg" role="radiogroup" aria-label="How the board looks">
          <button role="radio" aria-checked={use === BOARD} className={use === BOARD ? "on" : ""} onClick={() => pickLook(BOARD)}>Board</button>
          <button role="radio" aria-checked={use === second} className={use === second ? "on" : ""} onClick={() => pickLook(second)}
            title={otherName(second, saved)}>
            {otherName(second, saved)}
          </button>
        </div>
      )}
      {!phone && (
        <button className="btn ghost icon-label looks-btn" onClick={onOpenList} aria-haspopup="dialog"
          title="Looks: other ways to draw this board">
          <LooksIcon /><span className="label">Looks</span>
        </button>
      )}
    </div>
  );
}
