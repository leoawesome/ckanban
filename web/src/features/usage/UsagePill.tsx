import { useEffect, useRef, useState } from "react";
import { useLayer } from "../../lib/layers";
import { runStatusText } from "../board/boardStats";
import type { UsageState } from "../../hooks/useUsage";
import { useWantUsage } from "../../hooks/useProviders";
import { ClaudeAccountsView } from "../claudeAccounts/ClaudeAccountsView";
import { useSignInRequest } from "../claudeAccounts/useClaudeAccounts";
import { PlanHead, PlanList, UsageMeters, usePlanRows, type BoardRuns } from "./PlanUsage";

export type { BoardRuns } from "./PlanUsage";

type UsageView = "list" | "accounts";

/** A request to open the usage panel: `at` changes on every request; `view` "accounts" opens it on Claude accounts. */
export type UsageRequest = { at: number; view?: UsageView };

/** The popup's two views: the list, or the Claude accounts settings. Focus moves into the view that opens (also when it starts on accounts). */
function useViews(start: UsageView = "list") {
  const [view, setView] = useState<UsageView>(start);
  const back = useRef<HTMLButtonElement>(null);
  const link = useRef<HTMLButtonElement>(null);
  const moved = useRef(start !== "list");
  useEffect(() => {
    if (!moved.current) return;
    (view === "accounts" ? back : link).current?.focus();
  }, [view]);
  const go = (v: UsageView) => { moved.current = true; setView(v); };
  return { view, back, link, toAccounts: () => go("accounts"), toList: () => go("list"), reset: () => { moved.current = false; setView("list"); } };
}

/**
 * Header status: the board's run count ("6 working") then one meter per Claude account and per other AI that reports
 * plan windows (phones hide it and show the list in the More sheet). A click on either opens the popup: every AI's
 * 5-hour and longer window, a note when an account is full, the board's runs, and "Claude accounts ›".
 * `board`: undefined without a board, null while its tickets load (no count is shown then).
 */
export function StatusPill({ state, board, openRequest }: { state: UsageState; board?: BoardRuns | null; openRequest?: UsageRequest | null }) {
  const { rows, accounts } = usePlanRows(state);
  const [open, setOpen] = useState(false);
  const views = useViews();
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); views.reset(); };
  const toggle = () => (open ? close() : setOpen(true));

  // An added account's sign-in sheet opened from the popup: the popup steps aside.
  const signIn = useSignInRequest();
  useEffect(() => {
    if (signIn) close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signIn]);

  // ⌘K "Usage" opens the popup on its list; Board settings' "Manage accounts" opens it on Claude accounts.
  useEffect(() => {
    if (!openRequest) return;
    setOpen(true);
    if (openRequest.view === "accounts") views.toAccounts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);

  useLayer(() => {
    if (views.view === "accounts") return views.toList();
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
          aria-label={loadingRuns ? "Loading the board" : `${runs}: open plan usage`} onClick={toggle} title="Runs on this board, and how much of each AI's plan is used">
          {loadingRuns ? <span className="pill-skeleton" aria-hidden /> : runs}
        </button>
      )}
      <UsageMeters rows={rows} open={open} onOpen={toggle} />
      {board === undefined && !rows.some((r) => r.short || r.long) && (
        <button ref={pill} className="pill usage-pill" aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>Usage</button>
      )}
      {open && (
        <div className="usage-pop" role="dialog" aria-label={views.view === "list" ? "Plan usage" : "Claude accounts"}>
          {views.view === "list" ? <PopList state={state} rows={rows} accounts={accounts} board={board} views={views} /> : <ClaudeAccountsView onBack={views.toList} backRef={views.back} rows={rows} />}
        </div>
      )}
    </div>
  );
}

/** The list view; mounted only while the popup is open, so the server polls the meters that poll only while wanted. */
function PopList({ state, rows, accounts, board, views }: {
  state: UsageState; rows: ReturnType<typeof usePlanRows>["rows"]; accounts: ReturnType<typeof usePlanRows>["accounts"];
  board?: BoardRuns | null; views: ReturnType<typeof useViews>;
}) {
  useWantUsage();
  return (
    <>
      <PlanHead state={state} />
      <PlanList state={state} rows={rows} accounts={accounts} board={board} onAccounts={views.toAccounts} accountsRef={views.link} />
    </>
  );
}

/** Phone More sheet: the same list as the popup (rows stack), and "Claude accounts ›" opens that view in the sheet. */
export function UsageBox({ state, board, start }: { state: UsageState; board?: BoardRuns | null; start?: UsageView }) {
  const { rows, accounts } = usePlanRows(state);
  const views = useViews(start);
  useWantUsage();
  return (
    <div className="usage-box">
      {views.view === "list" ? (
        <>
          <PlanHead state={state} />
          <PlanList state={state} rows={rows} accounts={accounts} board={board} onAccounts={views.toAccounts} accountsRef={views.link} />
        </>
      ) : <ClaudeAccountsView onBack={views.toList} backRef={views.back} rows={rows} />}
    </div>
  );
}
