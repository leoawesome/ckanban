import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { useLayer } from "../../lib/layers";
import { runStatusText } from "../board/boardStats";
import type { UsageState } from "../../hooks/useUsage";
import { useWantUsage } from "../../hooks/useProviders";
import { PlanSessions, type UseTarget } from "./PlanSessions";
import { PlanHead, PlanList, UsageMeters, usePlanRows, type BoardRuns } from "./PlanUsage";

export type { BoardRuns } from "./PlanUsage";

export type UsageRequest = { at: number };

/**
 * Header status: the board's run count ("6 working") then one meter per AI that reports
 * plan windows (phones hide it and show the list at the top of the Menu). A click on either opens the popup: every AI's
 * 5-hour and longer window, a note when Claude is full and the board runs.
 * `board`: undefined without a board or on the Chat page (all boards), null while its tickets load (no count is shown then).
 */
export function StatusPill({ state, board, openRequest, onTaken, meters, popupOnly, onOpenUse }: {
  state: UsageState; board?: BoardRuns | null; openRequest?: UsageRequest | null;
  /** The request was heard: forget it, or the popup opens again where the meters are drawn next. */
  onTaken?: () => void;
  /** About how many meters to draw, where there is little room. */
  meters?: number;
  /** No button here: only a request opens the popup (the Chat page in a narrow window). */
  popupOnly?: boolean;
  /** A row of "What used the 5 hours" was picked: the popup has closed. */
  onOpenUse: (to: UseTarget) => void;
}) {
  const { rows } = usePlanRows(state);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); };
  const toggle = () => (open ? close() : setOpen(true));

  useEffect(() => {
    if (!openRequest) return;
    setOpen(true);
    onTaken?.();
  }, [openRequest]);

  useLayer(() => {
    close();
    pill.current?.focus();
  }, { active: open });
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const loadingRuns = board === null;
  const runs = board ? runStatusText(board.runs, board.queued) : null;

  return (
    <div className="usage" ref={root}>
      {board !== undefined && (
        <button ref={pill} className={`pill usage-pill${loadingRuns ? " is-loading" : ""}`} aria-haspopup="dialog" aria-expanded={open}
          aria-label={loadingRuns ? "Loading the board" : `${runs}: open plan usage`} onClick={toggle} title="Runs on this board, and how much of each AI's plan is used (G then U)">
          {loadingRuns ? <span className="pill-skeleton" aria-hidden /> : runs}
        </button>
      )}
      {!popupOnly && <UsageMeters rows={rows} open={open} onOpen={toggle} max={meters} />}
      {!popupOnly && board === undefined && !rows.some((r) => r.short || r.long) && (
        <button ref={pill} className="pill usage-pill" aria-haspopup="dialog" aria-expanded={open} title="Plan usage (G then U)" onClick={toggle}>Usage</button>
      )}
      {open && (
        <div className="usage-pop" role="dialog" aria-label="Plan usage">
          <PopList state={state} rows={rows} board={board} onOpenUse={(to) => { close(); onOpenUse(to); }} />
        </div>
      )}
    </div>
  );
}

/**
 * The plans per AI, or over them "What used the 5 hours", with one step back to where its link was. Mounted only while
 * the popup or the Menu is open, so the server polls the meters that poll only while wanted.
 */
function PlanViews({ children, onOpenUse }: { children: (openUse: () => void, link: RefObject<HTMLButtonElement>) => ReactNode; onOpenUse: (to: UseTarget) => void }) {
  useWantUsage();
  const [use, setUse] = useState(false);
  const link = useRef<HTMLButtonElement>(null);
  const returned = useRef(false);
  useEffect(() => {
    if (use || !returned.current) return;
    returned.current = false;
    link.current?.focus();
  }, [use]);
  if (use) return <PlanSessions onBack={() => { returned.current = true; setUse(false); }} onOpen={onOpenUse} />;
  return children(() => setUse(true), link);
}

function PopList({ state, rows, board, onOpenUse }: {
  state: UsageState; rows: ReturnType<typeof usePlanRows>["rows"];
  board?: BoardRuns | null; onOpenUse: (to: UseTarget) => void;
}) {
  return (
    <PlanViews onOpenUse={onOpenUse}>
      {(openUse, link) => <>
        <PlanHead state={state} />
        <PlanList state={state} rows={rows} board={board} onUse={openUse} useLink={link} />
      </>}
    </PlanViews>
  );
}

/** The same list at the top of the phone's Menu; mounted only while Menu is open, as PopList. */
export function UsageBox({ state, board, onOpenUse }: { state: UsageState; board?: BoardRuns | null; onOpenUse: (to: UseTarget) => void }) {
  const { rows } = usePlanRows(state);
  return (
    <section className="usage-box" aria-label="Plan usage">
      <PlanViews onOpenUse={onOpenUse}>
        {(openUse, link) => <>
          <PlanHead state={state} />
          <div className="usage-box-list"><PlanList state={state} rows={rows} board={board} onUse={openUse} useLink={link} /></div>
        </>}
      </PlanViews>
    </section>
  );
}
