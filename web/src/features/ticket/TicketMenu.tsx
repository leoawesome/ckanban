import { useEffect, useRef, useState } from "react";
import { copy, type Ticket } from "../../lib/api";
import { useDeskName } from "./DeskName";
import { BranchIcon, BugIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, CopyIcon, HuddleIcon, InfoIcon, MoreIcon, MoveIcon, PinIcon, RefreshIcon, ShieldCheckIcon, SparkIcon, TerminalIcon, TrashIcon } from "../../components/icons";
import { capInputText, parseCap } from "../usage/capText";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import { aboutPct, limitDollars } from "../../lib/plan";
import { usePlanRate } from "../../hooks/usePlanTotals";

/**
 * "⋯" menu in the ticket panel header: the resume command first (the button's live dot points at it), then the groups
 * "How Claude works", "Get help" and "This ticket" (its last row folds away the branch and the linked Claude
 * Code chat), then Report a bug and, alone at the end, Delete. Hints are a grey line under the label.
 * ↑↓ move, Esc closes only the menu.
 */
export function TicketMenu({ onPick, choices, runSettings, ticket, working, live, linkedLabel, boardCap, onCap, onBranch, onMoveToBoard, onPickSession, onUnlink, onCheckPr, onReportBug, onRunSteps, onDelete, onHuddle, onContext, onPin, doneCheck, shapeCheck, otherAi, terminal = true, resumeNote, canBranch = true }: {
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
  /** Label of the linked Claude session, when there is one. */
  linkedLabel: string | null;
  /** The board's spending cap per run (null: none). */
  boardCap: number | null;
  /** Set this ticket's cap: an amount, 0 for none, null for the board's. */
  onCap: (usd: number | null) => Promise<unknown>;
  /** Branch the ticket (copy of its conversation + committed code); only offered once it has a conversation. */
  onBranch: () => void;
  /** Move a Backlog ticket to another board; missing when there is no other board. */
  onMoveToBoard?: () => void;
  onPickSession: () => void;
  onUnlink: () => void;
  onCheckPr: () => void;
  onReportBug: () => void;
  /** Open "What the last run did" (missing: no run has left a summary yet, so the item is left out). */
  onRunSteps?: () => void;
  /** Open the Huddle tab (hidden until the ticket has a huddle) to start one. */
  onHuddle?: () => void;
  onDelete: () => void;
  /** 📌 Pin to top / Unpin (missing on a Done ticket that isn't pinned). */
  onPin?: () => void;
  /** Turn the per-ticket skip of the board's done check on or off (missing: the board has no check). */
  doneCheck?: () => void;
  /** Turn the shape check on or off (missing: the ticket can't have one, a main ticket or a task). */
  shapeCheck?: () => void;
  /** The ticket runs on another AI (its name, "Codex"): the Claude Code items (copy this ticket, linking a Claude Code
   *  chat) are left out, not greyed. */
  otherAi?: string | null;
  /** The ticket's AI can copy its conversation into a new ticket (its `branch` capability); default yes. */
  canBranch?: boolean;
  /** The ticket's AI can reopen its chat in a terminal (`capabilities.terminal`): the resume command row shows. */
  terminal?: boolean;
  /** A short line under the resume command (Gemini: agy may first ask for a colour scheme). */
  resumeNote?: string;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  // "Work details": shut each time the menu opens.
  const [fold, setFold] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>();
  const close = (focusButton = true) => {
    clearTimeout(closeTimer.current);
    setOpen(false);
    setCopied(null);
    setFold(false);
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
      setCopied(key === "id" ? "id-failed" : null);
      return;
    }
    setCopied(key);
    closeTimer.current = setTimeout(() => close(), 700);
  };
  const pick = (fn: () => void) => () => { close(false); onPick?.(); fn(); };

  const hasSession = !!(ticket.workdir && ticket.sessionId);
  const canLink = !hasSession && !working && ticket.status !== "done" && ticket.runCount === 0;
  const { who: ai } = useDeskName();
  const wait = `Wait until ${ai} is done`;
  const showResume = !!(terminal && ticket.resumeCommand);
  const showTry = !!(canBranch && ticket.session);
  const showLinkEdit = !otherAi && hasSession && !working;
  const showLinkNew = !otherAi && canLink;
  const howWorks = !!(runSettings || shapeCheck || doneCheck || onContext);
  const getHelp = !!(onHuddle || showTry);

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
            {/* First, on its own: the ⋯ button's live dot points at it. */}
            {showResume && (
              <button role="menuitem" className="term-block" disabled={working}
                title={working ? wait : ticket.resumeCommand!}
                onClick={() => copyItem("resume", ticket.resumeCommand!)}>
                <span className="term-bar">
                  <span>Resume in your terminal</span>
                  {live && <span className="live-badge"><span className="live-dot" /> open now</span>}
                  <span className="term-copy">{working ? wait : copied === "resume" ? "Copied ✓" : "Click to copy"}</span>
                </span>
                <span className="term-line">{ticket.resumeCommand}</span>
                {resumeNote && <span className="term-note">{resumeNote}</span>}
              </button>
            )}
            {howWorks && <div className="menu-heading">How {ai} works</div>}
            {runSettings && (
              <button role="menuitem" className="menu-item run-settings-item" disabled={runSettings.disabled} onClick={pick(runSettings.onOpen)}
                title="Change the model and effort for this ticket's next runs">
                <span className="menu-icon" aria-hidden><SparkIcon size={14} /></span>
                <span className="menu-label">Teammate, model and effort<small className="menu-sub">{runSettings.disabled ? "Pause to make changes" : runSettings.value}</small></span>
              </button>
            )}
            {choices?.map(choice => <button key={choice.label} role="menuitem" className="menu-item" onClick={() => { close(); choice.show(); }}>
              <span className="menu-label">{choice.label}<small className="menu-sub">{choice.value} · Next run</small></span>
              <ChevronRightIcon size={14} />
            </button>)}
            {runSettings?.pause && <button role="menuitem" className="menu-item" onClick={pick(runSettings.pause)}>
              <span className="menu-label">Pause</span>
            </button>}
            {shapeCheck && (
              <button role="menuitemcheckbox" aria-checked={!!ticket.shapeCheck} className="menu-item" onClick={pick(shapeCheck)}
                title="The run builds a rough version first and waits for your look before the details and tests">
                <span className="menu-icon" aria-hidden><span className={`menu-box${ticket.shapeCheck ? " on" : ""}`}>{ticket.shapeCheck && <CheckIcon size={12} />}</span></span>
                <span className="menu-label">Show me a rough version first{ticket.main && <small className="menu-sub">When {ai} does it in one go</small>}</span>
              </button>
            )}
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
                <span className="menu-label">Start a huddle…<small className="menu-sub">Teammates review or work with {ai}</small></span>
              </button>
            )}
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
            {onRunSteps && (
              <button role="menuitem" className="menu-item" onClick={pick(onRunSteps)}
                title="Commands from the last run that reach outside this ticket's folder or are hard to take back, and the files it touched">
                <span className="menu-icon" aria-hidden><ShieldCheckIcon size={14} /></span>
                <span className="menu-label">What the last run did…</span>
              </button>
            )}
            <button role="menuitem" className="menu-item" onClick={() => copyItem("id", ticket.id)}>
              <span className="menu-icon" aria-hidden>{copied === "id" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</span>
              <span className="menu-label" aria-live="polite">{copied === "id" ? "Copied ✓" : copied === "id-failed" ? "Copy failed" : "Copy ticket ID"}</span>
              <span className="menu-value">{ticket.id}</span>
            </button>
            {(ticket.branch || showLinkEdit || showLinkNew) && (
              <button role="menuitem" className="menu-item" aria-expanded={fold} onClick={() => setFold((f) => !f)}>
                <span className="menu-icon" aria-hidden>{fold ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}</span>
                <span className="menu-label">Work details</span>
              </button>
            )}
            {/* Folded rows are unmounted, not hidden, so ↑↓ skip them while the fold is shut. */}
            {fold && (
              <>
                {ticket.branch && (
                  <button role="menuitem" className="menu-item" title={ticket.worktree ?? undefined} onClick={() => copyItem("branch", ticket.branch!)}>
                    <span className="menu-icon" aria-hidden>{copied === "branch" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</span>
                    <span className="menu-label">{copied === "branch" ? "Copied ✓" : "Copy branch"}</span>
                    <span className="menu-value">{ticket.branch}</span>
                  </button>
                )}
                {showLinkEdit && (
                  <>
                    <button role="menuitem" className="menu-item" onClick={pick(onPickSession)}>
                      <span className="menu-icon" aria-hidden><TerminalIcon size={14} /></span>
                      <span className="menu-label">Change linked Claude Code chat…</span>
                      {linkedLabel && <span className="menu-value">{linkedLabel}</span>}
                    </button>
                    <button role="menuitem" className="menu-item" onClick={pick(onUnlink)}>
                      <span className="menu-icon" aria-hidden><CloseIcon size={14} /></span>
                      <span className="menu-label">Unlink Claude Code chat</span>
                    </button>
                  </>
                )}
                {showLinkNew && (
                  <button role="menuitem" className="menu-item" onClick={pick(onPickSession)}>
                    <span className="menu-icon" aria-hidden><TerminalIcon size={14} /></span>
                    <span className="menu-label">Continue a Claude Code chat…</span>
                  </button>
                )}
              </>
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
