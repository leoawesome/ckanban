import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { copy, type Ticket } from "../../lib/api";
import { useDeskName } from "./DeskName";
import { AtIcon, BoardIcon, BranchIcon, CheckIcon, ChevronRightIcon, CopyIcon, EyeIcon, HuddleIcon, InfoIcon, MoreIcon, MoveIcon, PauseIcon, RefreshIcon, ShieldCheckIcon, SparkIcon, TrashIcon } from "../../components/icons";
import { afterBackSteps } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { KeyHint } from "../../components/KeyHint";
import { MenuSheet } from "../../components/MenuSheet";

/**
 * The ticket's ⋯ actions as grouped cards: three quick buttons (copy ID, copy branch, Context), then "How @name works",
 * "Get help" and the ticket itself (move, PR check, delete). A group with nothing in it is left out.
 * ↑↓ move through every item, Esc closes only the menu.
 */
export function TicketMenu({ onPick, runSettings, ticket, working, live, onBranch, onMoveToBoard, onCheckPr, onDelete, onHuddle, onCarry, onInvite, meetingOpen, onContext, doneCheck, tracking, canBranch = true }: {
  onPick?: () => void;
  /** Opens the same staged settings as the avatar. `carryLocked`: someone else can carry on only once the work stops. */
  runSettings?: { pause?: () => void; carryLocked?: boolean; value: string; onOpen: () => void };
  /** Open the chat's Context panel (how much Claude is holding in mind). */
  onContext?: () => void;
  ticket: Ticket;
  working: boolean;
  /** The session is open in a terminal right now. */
  live: boolean;
  /** Branch the ticket (copy of its conversation + committed code); only offered once it has a conversation. */
  onBranch: () => void;
  /** Move a Backlog ticket to another board; missing when there is no other board. */
  onMoveToBoard?: () => void;
  onCheckPr: () => void;
  /** Start a meeting or look in on an active one. */
  onCarry?: () => void;
  onInvite?: () => void;
  meetingOpen?: boolean;
  onHuddle?: () => void;
  onDelete: () => void;
  /** Turn the per-ticket skip of the board's done check on or off (missing: the board has no check). */
  doneCheck?: () => void;
  /** Turn Tracking only on or off (stays on the board, never asks for the user). */
  tracking?: () => void;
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

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => items()[0]?.focus());
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  const onKey = (e: React.KeyboardEvent) => {
    const list = items();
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
  // With onPick the details sheet under this menu closes too: two Back steps go, and a window opened at once would take
  // over only one of them, leaving a Back that does nothing.
  const pick = (fn: () => void) => () => { close(false); if (onPick) { onPick(); afterBackSteps(fn); } else fn(); };
  const copyLabel = (key: string, label: string) => copied === key ? "Copied ✓" : copied === key + "-failed" ? "Copy failed" : label;

  const { who: ai } = useDeskName();
  const wait = `Wait until ${ai} is done`;
  const showTry = !!(canBranch && ticket.session);
  const howWorks = !!(runSettings || doneCheck);
  const getHelp = !!(onHuddle || onCarry || onInvite || showTry);
  const moveBoard = ticket.status === "backlog" && !!onMoveToBoard;
  const checkPr = !!ticket.prUrl && ticket.status === "review";

  return (
    <div className="ticket-menu-wrap" ref={root}>
      <button ref={button} className={`icon-btn more-btn ${open ? "on" : ""}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={live ? "Ticket actions (open in a terminal)" : "Ticket actions"}
        title="Ticket actions (.)" onClick={() => (open ? close() : setOpen(true))}>
        <MoreIcon size={16} />
        {live && <span className="more-dot" aria-hidden />}
        <KeyHint keys="." />
      </button>
      {open && (
        <MenuSheet onClose={() => close(false)}>
          <div className="inbox-menu ticket-menu" role="menu" aria-label="Ticket actions" ref={menu} onKeyDown={onKey}>
            <div className="tm-quick" role="group" aria-label="Quick actions">
              <button role="menuitem" className="tm-q" title={ticket.id} onClick={() => copyItem("id", ticket.id)}>
                <Tile tone={copied === "id" ? "ok" : "mute"}>{copied === "id" ? <CheckIcon size={16} /> : <CopyIcon size={16} />}</Tile>
                <span aria-live="polite">{copyLabel("id", "Copy ID")}</span>
              </button>
              {ticket.branch && (
                <button role="menuitem" className="tm-q" title={ticket.branch} onClick={() => copyItem("branch", ticket.branch!)}>
                  <Tile tone={copied === "branch" ? "ok" : "mute"}>{copied === "branch" ? <CheckIcon size={16} /> : <BranchIcon size={16} />}</Tile>
                  <span aria-live="polite">{copyLabel("branch", "Copy branch")}</span>
                </button>
              )}
              {onContext && (
                <button role="menuitem" className="tm-q" title={`How much ${ai} is holding in mind`} onClick={pick(onContext)}>
                  <Tile tone="info"><InfoIcon size={16} /></Tile>
                  <span>Context</span>
                </button>
              )}
            </div>
            {howWorks && <Group title={`How ${ai} works`}>
              {runSettings && (
                <button role="menuitem" className="menu-item run-settings-item" onClick={pick(runSettings.onOpen)}
                  title="Change the teammate, model and effort for this ticket's next runs">
                  <Tile tone="plan"><SparkIcon size={16} /></Tile>
                  <span className="menu-label">Teammate and model
                    <span className="tm-chips">{runSettings.value.split(" · ").map((part, i) => <Fragment key={i}>
                        {i > 0 && <span className="sr-only"> · </span>}<span className={`tm-chip${i ? " hi" : ""}`}>{part}</span>
                      </Fragment>)}</span>
                  </span>
                  <span className="tm-chev" aria-hidden><ChevronRightIcon size={14} /></span>
                </button>
              )}
              {doneCheck && (
                <button role="menuitemcheckbox" aria-checked={!!ticket.skipDoneCheck} className="menu-item" onClick={doneCheck}
                  title="The board runs its done check when a run changed files and says it's done">
                  <Tile tone="ok"><ShieldCheckIcon size={16} /></Tile>
                  <span className="menu-label">Skip the done check</span>
                  <span className={`tm-switch${ticket.skipDoneCheck ? " on" : ""}`} aria-hidden />
                </button>
              )}
              {runSettings?.pause && <button role="menuitem" className="menu-item" onClick={pick(runSettings.pause)}>
                <Tile tone="warn"><PauseIcon size={16} /></Tile>
                <span className="menu-label">Pause</span>
              </button>}
            </Group>}
            {getHelp && <Group title="Get help">
              {onHuddle && (
                <button role="menuitem" className="menu-item" onClick={pick(onHuddle)}>
                  <Tile tone="info"><HuddleIcon size={16} /></Tile>
                  <span className="menu-label">{meetingOpen ? "Look in on meeting" : "Call a meeting"}</span>
                  <span className="tm-chev" aria-hidden><ChevronRightIcon size={14} /></span>
                </button>
              )}
              {onCarry && <button role="menuitem" className="menu-item" disabled={runSettings?.carryLocked} onClick={pick(onCarry)}>
                <Tile tone="plan"><MoveIcon size={16} /></Tile>
                <span className="menu-label">Let someone else carry on</span>
                <span className="tm-chev" aria-hidden><ChevronRightIcon size={14} /></span>
              </button>}
              {onInvite && <button role="menuitem" className="menu-item" onClick={pick(onInvite)}>
                <Tile tone="ok"><AtIcon size={16} /></Tile>
                <span className="menu-label">Invite a guest</span>
                <span className="tm-chev" aria-hidden><ChevronRightIcon size={14} /></span>
              </button>}
              {showTry && (
                <button role="menuitem" className="menu-item" disabled={working}
                  title={working ? wait : "New ticket in Planning with a copy of this conversation and the work this one has saved"}
                  onClick={pick(onBranch)}>
                  <Tile tone="mute"><BranchIcon size={16} /></Tile>
                  <span className="menu-label">Try another direction<small className="menu-sub">{working ? wait : "Copy chat and work to a new ticket"}</small></span>
                  <span className="tm-chev" aria-hidden><ChevronRightIcon size={14} /></span>
                </button>
              )}
            </Group>}
            <Group title={tracking ? "This ticket" : undefined}>
              {tracking && (
                <button role="menuitemcheckbox" aria-checked={!!ticket.tracking?.on} className="menu-item" onClick={tracking}
                  title="Keep it on the board without Need me or alerts until you turn it off">
                  <span className="menu-icon" aria-hidden><EyeIcon size={14} /></span>
                  <span className="menu-label">Tracking only<small className="menu-sub">Moves to Tracking and never asks for you. Follow-ups still come.</small></span>
                  <span className={`tm-switch${ticket.tracking?.on ? " on" : ""}`} aria-hidden />
                </button>
              )}
              {moveBoard && (
                <button role="menuitem" className="menu-item" disabled={working}
                  title={working ? wait : "Send this ticket to the Backlog of another board"} onClick={pick(onMoveToBoard!)}>
                  <Tile tone="mute"><BoardIcon size={16} /></Tile>
                  <span className="menu-label">Move to another board…<small className="menu-sub">{working ? wait : "Title, description, tags, how it starts"}</small></span>
                </button>
              )}
              {checkPr && (
                <button role="menuitem" className="menu-item" onClick={pick(onCheckPr)}>
                  <Tile tone="info"><RefreshIcon size={16} /></Tile>
                  <span className="menu-label">Check PR status now</span>
                </button>
              )}
              <button role="menuitem" className="menu-item danger" onClick={pick(onDelete)}>
                <Tile tone="err"><TrashIcon size={16} /></Tile>
                <span className="menu-label">Delete ticket…</span>
              </button>
            </Group>
          </div>
        </MenuSheet>
      )}
    </div>
  );
}

type Tone = "info" | "plan" | "ok" | "warn" | "err" | "mute";
/** An action's icon on a small tinted tile: blue for help and info, purple for the teammate, green for on and good,
 *  amber for pause, red for delete, grey for copies. */
function Tile({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`tm-tile t-${tone}`} aria-hidden>{children}</span>;
}

/** One card of rows, with its small heading above. */
function Group({ title, children }: { title?: string; children: ReactNode }) {
  return <>
    {title && <div className="tm-head" aria-hidden>{title}</div>}
    <div className="tm-group" role="group" aria-label={title ?? "This ticket"}>{children}</div>
  </>;
}
