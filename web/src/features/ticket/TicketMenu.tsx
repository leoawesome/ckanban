import { useEffect, useRef, useState } from "react";
import { copy, type Ticket } from "../../lib/api";
import { useDeskName } from "./DeskName";
import { BranchIcon, BugIcon, CheckIcon, ChevronRightIcon, CopyIcon, HuddleIcon, InfoIcon, MoreIcon, MoveIcon, PinIcon, RefreshIcon, SparkIcon, TrashIcon } from "../../components/icons";
import { capInputText, parseCap } from "../usage/capText";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import { aboutPct, limitDollars } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";

/**
 * Ticket actions start with the copy shortcuts.
 * ↑↓ move, Esc closes only the menu.
 */
export function TicketMenu({ onPick, choices, runSettings, ticket, working, live, boardCap, onCap, onBranch, onMoveToBoard, onCheckPr, onReportBug, onDelete, onHuddle, onCarry, onInvite, meetingOpen, onContext, onPin, doneCheck, otherAi, canBranch = true }: {
  onPick?: () => void;
  choices?: import("./RunSettings").RunChoice[];
  /** Opens the same staged settings as the avatar. */
  runSettings?: { pause?: () => void; disabled?: boolean; value: string; onOpen: () => void };
  /** Open the chat's Context panel (how much Claude is holding in mind). */
  onContext?: () => void;
  ticket: Ticket;
  working: boolean;
  /** The session is open in a terminal right now. */
  live: boolean;
  /** The board's spending cap per run (null: none). */
  boardCap: number | null;
  /** Set this ticket's cap: an amount, 0 for none, null for the board's. */
  onCap: (usd: number | null) => Promise<unknown>;
  /** Branch the ticket (copy of its conversation + committed code); only offered once it has a conversation. */
  onBranch: () => void;
  /** Move a Backlog ticket to another board; missing when there is no other board. */
  onMoveToBoard?: () => void;
  onCheckPr: () => void;
  onReportBug: () => void;
  /** Start a meeting or look in on an active one. */
  onCarry?: () => void;
  onInvite?: () => void;
  meetingOpen?: boolean;
  onHuddle?: () => void;
  onDelete: () => void;
  /** 📌 Pin to top / Unpin (missing on a Done ticket that isn't pinned). */
  onPin?: () => void;
  /** Turn the per-ticket skip of the board's done check on or off (missing: the board has no check). */
  doneCheck?: () => void;
  otherAi?: string | null;
  /** The ticket's AI can copy its conversation into a new ticket (its `branch` capability); default yes. */
  canBranch?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>();
  const close = (focusButton = true) => {
    clearTimeout(closeTimer.current);
    setOpen(false);
    setCopied(null);
    if (focusButton) button.current?.focus();
  };
  useLayer(() => close(), { active: open });

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)")?.focus());
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const onKey = (e: React.KeyboardEvent) => {
    const list = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => list[(i + list.length) % list.length]?.focus();
    if (e.key === "ArrowDown") { e.preventDefault(); go(at + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(at - 1); }
  };
  // Copy, show "Copied" for a moment, then close.
  const copyItem = async (key: string, text: string) => {
    const ok = await copy(text);
    clearTimeout(closeTimer.current);
    if (!ok) {
      setCopied(key + "-failed");
      return;
    }
    setCopied(key);
    closeTimer.current = setTimeout(() => close(), 700);
  };
  const pick = (fn: () => void) => () => { close(false); onPick?.(); fn(); };

  const { who: ai } = useDeskName();
  const wait = `Wait until ${ai} is done`;
  const showTry = !!(canBranch && ticket.session);
  const howWorks = !!(runSettings || doneCheck || onContext);
  const getHelp = !!(onHuddle || onCarry || onInvite || showTry);

  return (
    <div className="ticket-menu-wrap" ref={root}>
      <button ref={button} className={`icon-btn more-btn ${open ? "on" : ""}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={live ? "Ticket actions (open in a terminal)" : "Ticket actions"}
        title="Ticket actions" onClick={() => (open ? close() : setOpen(true))}>
        <MoreIcon size={16} />
        {live && <span className="more-dot" aria-hidden />}
      </button>
      {open && (
        <MenuSheet onClose={() => close(false)}>
          <div className="inbox-menu ticket-menu" role="menu" aria-label="Ticket actions" ref={menu} onKeyDown={onKey}>
            <button role="menuitem" className="menu-item" onClick={() => copyItem("id", ticket.id)}>
              <span className="menu-icon" aria-hidden>{copied === "id" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</span>
              <span className="menu-label" aria-live="polite">{copied === "id" ? "Copied ✓" : copied === "id-failed" ? "Copy failed" : "Copy ticket ID"}</span>
              <span className="menu-value">{ticket.id}</span>
            </button>
            {ticket.branch && (
              <button role="menuitem" className="menu-item" title={ticket.worktree ?? undefined} onClick={() => copyItem("branch", ticket.branch!)}>
                <span className="menu-icon" aria-hidden>{copied === "branch" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</span>
                <span className="menu-label" aria-live="polite">{copied === "branch" ? "Copied ✓" : copied === "branch-failed" ? "Copy failed" : "Copy branch"}</span>
                <span className="menu-value">{ticket.branch}</span>
              </button>
            )}
            {howWorks && <div className="menu-heading">How {ai} works</div>}
            {runSettings && (
              <button role="menuitem" className="menu-item run-settings-item" onClick={pick(runSettings.onOpen)}
                title="Change the model and effort for this ticket's next runs">
                <span className="menu-icon" aria-hidden><SparkIcon size={14} /></span>
                <span className="menu-label">Switch teammate or change model<small className="menu-sub">{runSettings.disabled ? "Pause to make changes" : runSettings.value}</small></span>
              </button>
            )}
            {choices?.map(choice => <button key={choice.label} role="menuitem" className="menu-item" onClick={() => { close(); choice.show(); }}>
              <span className="menu-label">{choice.label}<small className="menu-sub">{choice.value} · Next run</small></span>
              <ChevronRightIcon size={14} />
            </button>)}
            {runSettings?.pause && <button role="menuitem" className="menu-item" onClick={pick(runSettings.pause)}>
              <span className="menu-label">Pause</span>
            </button>}
            {doneCheck && (
              <button role="menuitemcheckbox" aria-checked={!!ticket.skipDoneCheck} className="menu-item" onClick={pick(doneCheck)}
                title="The board runs its done check when a run changed files and says it's done">
                <span className="menu-icon" aria-hidden><span className={`menu-box${ticket.skipDoneCheck ? " on" : ""}`}>{ticket.skipDoneCheck && <CheckIcon size={12} />}</span></span>
                <span className="menu-label">Skip the done check for this ticket</span>
              </button>
            )}
            {onContext && (
              <button role="menuitem" className="menu-item" onClick={pick(onContext)}>
                <span className="menu-icon" aria-hidden><InfoIcon size={14} /></span>
                <span className="menu-label">Context<small className="menu-sub">How much {ai} is holding in mind</small></span>
              </button>
            )}
            {getHelp && <div className="menu-heading">Get help</div>}
            {onHuddle && (
              <button role="menuitem" className="menu-item" onClick={pick(onHuddle)}>
                <span className="menu-icon" aria-hidden><HuddleIcon size={14} /></span>
                <span className="menu-label">{meetingOpen ? "Look in on meeting" : "Call a meeting"}</span>
              </button>
            )}
            {onCarry && <button role="menuitem" className="menu-item" disabled={runSettings?.disabled} onClick={pick(onCarry)}>
              <span className="menu-icon" aria-hidden><MoveIcon size={14} /></span>
              <span className="menu-label">Let someone else carry on</span>
            </button>}
            {onInvite && <button role="menuitem" className="menu-item" onClick={pick(onInvite)}>
              <span className="menu-icon" aria-hidden>@</span>
              <span className="menu-label">Invite a guest</span>
            </button>}
            {showTry && (
              <button role="menuitem" className="menu-item" disabled={working}
                title={working ? wait : "New ticket in Planning with a copy of this conversation and the work this one has saved"}
                onClick={pick(onBranch)}>
                <span className="menu-icon" aria-hidden><BranchIcon size={14} /></span>
                <span className="menu-label">Try another direction (copy this ticket)…<small className="menu-sub">{working ? wait : "Copy chat + work"}</small></span>
              </button>
            )}
            <div className="menu-heading">This ticket</div>
            {/* The dollar cap is Claude's: another AI's runs don't count dollars, so it isn't offered there. */}
            {!otherAi && <CapRow ticket={ticket} boardCap={boardCap} onCap={onCap} />}
            {onPin && (
              <button role="menuitem" className="menu-item" onClick={pick(onPin)}
                title={ticket.pinnedAt ? "Let the card go back to its usual place in the column" : "Keep the card at the top of its column, wherever it moves, until Done"}>
                <span className="menu-icon" aria-hidden><PinIcon size={14} /></span>
                <span className="menu-label">{ticket.pinnedAt ? "Unpin" : "Pin to top"}</span>
                <span className="menu-hint menu-key">P</span>
              </button>
            )}
            {ticket.status === "backlog" && onMoveToBoard && (
              <button role="menuitem" className="menu-item" disabled={working}
                title={working ? wait : "Send this ticket to the Backlog of another board"} onClick={pick(onMoveToBoard)}>
                <span className="menu-icon" aria-hidden><MoveIcon size={14} /></span>
                <span className="menu-label">Move to board…<small className="menu-sub">{working ? wait : "Title, description, tags"}</small></span>
              </button>
            )}
            {ticket.prUrl && ticket.status === "review" && (
              <button role="menuitem" className="menu-item" onClick={pick(onCheckPr)}>
                <span className="menu-icon" aria-hidden><RefreshIcon size={14} /></span>
                <span className="menu-label">Check PR status now</span>
              </button>
            )}
            <button role="menuitem" className="menu-item" title="Something wrong with ckanban on this ticket? File a GitHub issue with its details attached"
              onClick={pick(onReportBug)}>
              <span className="menu-icon" aria-hidden><BugIcon size={14} /></span>
              <span className="menu-label">Report a bug in ckanban</span>
            </button>
            <div className="menu-sep" role="separator" />
            <button role="menuitem" className="menu-item danger" onClick={pick(onDelete)}>
              <span className="menu-icon" aria-hidden><TrashIcon size={14} /></span>
              <span className="menu-label">Delete ticket…</span>
            </button>
          </div>
        </MenuSheet>
      )}
    </div>
  );
}

/**
 * The ticket's spending cap per run: typed, saved with Enter or on leaving the field (empty: the board's, 0: none).
 * Also saved when the menu goes away while the field still holds a new amount: a swipe that shuts the phone sheet
 * doesn't blur the field first, so without this the typed cap was lost.
 */
function CapRow({ ticket, boardCap, onCap }: { ticket: Ticket; boardCap: number | null; onCap: (usd: number | null) => Promise<unknown> }) {
  const own = ticket.runCapUsd;
  const [text, setText] = useState(own === 0 ? "none" : capInputText(own));
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const value = parseCap(text);
  // The last amount sent, so a blur and the close right after it don't save twice.
  const sent = useRef<number | null | undefined>(own ?? null);
  const save = async () => {
    if (value === undefined || value === (own ?? null) || value === sent.current) return;
    sent.current = value;
    setState("saving");
    try {
      await onCap(value);
      setState("saved");
    } catch {
      sent.current = undefined;
      setState("error");
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => () => { void saveRef.current(); }, []);
  const rate = usePlanRate();
  const board = boardCap ? `board: ${limitDollars(boardCap)}` : "board: no cap";
  // The typed cap (else the board's) as plan %: "about 2% of your 5-hour window"; the dollars alone without a rate.
  const shown = value === null ? boardCap : value || null;
  const about = shown ? aboutPct(shown, rate) : null;
  const bad = value === undefined || state === "error";
  const hint = value === undefined ? "Type an amount, or none" : state === "saved" ? "Saved ✓" : state === "error" ? "Not saved" : state === "saving" ? "Saving…" : about ? `${about} of your 5-hour window${value === null ? " (board's cap)" : ""}` : board;
  return (
    <label className="menu-item cap-row" title="Each work run of this ticket stops once it has used this much, set in dollars. Empty: the board's cap; none: no cap.">
      <span className="menu-icon" aria-hidden />
      <span className="menu-label">Spending cap per run
        <small className={`menu-sub${bad ? " danger-text" : ""}`} role="status">{hint}</small>
      </span>
      <span className="cap-input">
        $<input inputMode="decimal" aria-label="Spending cap per run in dollars" value={text} placeholder={board}
          aria-invalid={value === undefined}
          onChange={(e) => { setText(e.target.value); setState("idle"); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); save(); } }} onBlur={save} />
      </span>
    </label>
  );
}
