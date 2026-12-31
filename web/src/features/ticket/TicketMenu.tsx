import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { copy, type Ticket } from "../../lib/api";
import { useDeskName } from "./DeskName";
import { ArrowDownIcon, ArrowUpIcon, AtIcon, BoardIcon, BranchIcon, CheckIcon, CopyIcon, EyeIcon, HuddleIcon, InfoIcon, MoreIcon, MoveIcon, PauseIcon, PinIcon, RefreshIcon, ShieldCheckIcon, SparkIcon, TrashIcon, UserPlusIcon } from "../../components/icons";
import { afterBackSteps } from "../../app/backEntry";
import { useLayer } from "../../lib/layers";
import { KeyHint } from "../../components/KeyHint";
import { MenuSheet } from "../../components/MenuSheet";
import { usePhone } from "../../hooks/usePhone";
import { useTicketShare } from "../share/ShareButton";
import { useChatMemory } from "./TicketSheet";

/**
 * The ticket's ⋯ actions, in its top bar: one plain list with thin lines between its groups (Share on a phone, moving
 * around, how the teammate works and who helps, the ticket itself, Delete). A row that doesn't apply is left out, and a group with no rows takes its line
 * along. What a row needs explained is its tooltip, which screen readers read too.
 * ↑↓ move through every row, a row's own key (J, K, P) picks it, Esc closes only the menu.
 */
export function TicketMenu({ shareAs, pin, nav, runSettings, ticket, working, live, onBranch, onMoveToBoard, onCheckPr, onDelete, onHuddle, onCarry, onInvite, meetingOpen, onContext, slug, doneCheck, tracking, canBranch = true }: {
  /** Phones: who works on the ticket ("@pip"), for a Share row at the top. A computer has a Share button instead. */
  shareAs?: string;
  /** Pin to the top of its column, or unpin; missing when it can't be pinned (Done). */
  pin?: { on: boolean; toggle: () => void };
  /** Computers: the neighbouring tickets of the column, each missing at its end. `off`: why none can be opened now. */
  nav?: { next?: () => void; prev?: () => void; off?: string };
  /** Opens the same staged settings as the avatar. `carryLocked`: someone else can carry on only once the work stops. */
  runSettings?: { pause?: () => void; carryLocked?: boolean; value: string; onOpen: () => void };
  /** Open the chat's Context panel (how much Claude is holding in mind). */
  onContext?: () => void;
  /** The board, for the share shown beside Context; without it the row has no value. */
  slug?: string;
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
  /** Turn Tracking only on or off (stays on the board, quiet until it asks the user something). */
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

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem], [role=menuitemcheckbox]") ?? [])];
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => items().find((i) => i.getAttribute("aria-disabled") !== "true")?.focus());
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
    else if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat) {
      const row = list.find((i) => i.dataset.key === e.key.toUpperCase());
      if (row) { e.preventDefault(); row.click(); }
    }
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
  // On a phone the menu is a sheet with a Back step of its own. What a row does waits until that step is gone: a new tab
  // in the address would land on it and be lost. The keyboard waits on ⋯, so a window opened here gives it back there.
  const phone = usePhone();
  const pick = (fn: () => void) => () => { close(phone); if (phone) afterBackSteps(fn); else fn(); };
  // Stays in the ticket: the keyboard goes back to the ⋯ button.
  const stay = (fn: () => void) => () => { close(); fn(); };
  const copyRow = (key: string, label: string, text: string) => (
    <Row icon={copied === key ? <CheckIcon size={16} /> : <CopyIcon size={16} />} title={text} onClick={() => copyItem(key, text)}
      label={<span aria-live="polite">{copied === key ? "Copied" : copied === key + "-failed" ? "Copy failed" : label}</span>} />
  );

  const { who: ai } = useDeskName();
  const wait = `Wait until ${ai} is done`;
  const share = useTicketShare(slug ?? "", ticket, shareAs ?? "");
  const groups: ReactNode[][] = [
    [
      shareAs && share && <Row icon={<UserPlusIcon size={16} />} label={share.on ? "Sharing" : "Share"} title={share.label}
        end={share.on && <span className="menu-value">{share.who}</span>} onClick={pick(share.open)} />,
    ],
    [
      pin && <Row icon={<PinIcon size={16} />} label={pin.on ? "Unpin" : "Pin to top"} keyName="P" title={pin.on ? "It is at the top of its column" : "Keep it at the top of its column"} onClick={stay(pin.toggle)} />,
      nav && <Row icon={<ArrowDownIcon size={16} />} label="Next ticket" keyName="J" off={nav.off ?? (nav.next ? undefined : "No ticket after this one in its column")} title="The one below it in its column (↓ or J)" onClick={stay(() => nav.next?.())} />,
      nav && <Row icon={<ArrowUpIcon size={16} />} label="Previous ticket" keyName="K" off={nav.off ?? (nav.prev ? undefined : "No ticket before this one in its column")} title="The one above it in its column (↑ or K)" onClick={stay(() => nav.prev?.())} />,
    ],
    [
      runSettings && <Row className="run-settings-item" icon={<SparkIcon size={16} />} label="Teammate and model" title="Change the teammate, model and effort for this ticket's next runs"
        end={<span className="menu-value" title={runSettings.value}>{runSettings.value}</span>} onClick={pick(runSettings.onOpen)} />,
      doneCheck && <Row icon={<ShieldCheckIcon size={16} />} label="Skip the done check" on={!!ticket.skipDoneCheck}
        title="The board runs its done check when a run changed files and says it's done" onClick={doneCheck} />,
      runSettings?.pause && <Row icon={<PauseIcon size={16} />} label="Pause" onClick={pick(runSettings.pause)} />,
      onHuddle && <Row icon={<HuddleIcon size={16} />} label={meetingOpen ? "Look in on meeting" : "Call a meeting"} onClick={pick(onHuddle)} />,
      onInvite && <Row icon={<AtIcon size={16} />} label="Invite a guest" onClick={pick(onInvite)} />,
      onCarry && <Row icon={<MoveIcon size={16} />} label="Let someone else carry on" off={runSettings?.carryLocked ? wait : undefined} onClick={pick(onCarry)} />,
      canBranch && ticket.session && <Row icon={<BranchIcon size={16} />} label="Try another direction" off={working ? wait : undefined}
        title="New ticket in Planning with a copy of this conversation and the work this one has saved" onClick={pick(onBranch)} />,
    ],
    [
      tracking && <Row icon={<EyeIcon size={16} />} label="Tracking only" on={!!ticket.tracking?.on}
        title="Moves to Tracking and stays quiet until it asks you something. Follow-ups still come." onClick={tracking} />,
      ticket.status === "backlog" && onMoveToBoard && <Row icon={<BoardIcon size={16} />} label="Move to another board…" off={working ? wait : undefined}
        title="Send it to the Backlog of another board, with its title, description, tags and how it starts" onClick={pick(onMoveToBoard)} />,
      ticket.prUrl && ticket.status === "review" && <Row icon={<RefreshIcon size={16} />} label="Check PR status now" onClick={pick(onCheckPr)} />,
      onContext && <Row icon={<InfoIcon size={16} />} label="Context" title={`How much ${ai} is holding in mind`}
        end={slug && <ContextShare slug={slug} id={ticket.id} />} onClick={pick(onContext)} />,
      copyRow("id", "Copy ID", ticket.id),
      ticket.branch && copyRow("branch", "Copy branch", ticket.branch),
    ],
    [<Row danger icon={<TrashIcon size={16} />} label="Delete ticket…" onClick={pick(onDelete)} />],
  ];

  return (
    <div className="ticket-menu-wrap" ref={root}>
      <button ref={button} className={`icon-btn more-btn ${open ? "on" : ""}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={live ? "Ticket actions (open in a terminal)" : "Ticket actions"}
        title="Ticket actions (.)" onClick={() => (open ? close() : setOpen(true))}>
        <MoreIcon size={phone ? 20 : 16} />
        {live && <span className="more-dot" aria-hidden />}
        <KeyHint keys="." />
      </button>
      {open && (
        <MenuSheet onClose={() => close(false)} onBack={() => close()}>
          <div className="inbox-menu ticket-menu" role="menu" aria-label="Ticket actions" ref={menu} onKeyDown={onKey}>
            {groups.map((rows) => rows.filter(Boolean)).filter((rows) => rows.length).map((rows, i) => (
              <Fragment key={i}>
                {i > 0 && <div className="menu-sep" role="separator" />}
                {rows.map((row, j) => <Fragment key={j}>{row}</Fragment>)}
              </Fragment>
            ))}
          </div>
        </MenuSheet>
      )}
    </div>
  );
}

/** One row, always the same shape: a grey icon, the name, then its value, switch or key. `on` makes it a switch.
 *  `off`: why it can't be picked now; it stays, greyed, with that as its tooltip, and the keyboard still reaches it. */
function Row({ icon, label, title, off, on, keyName, end, danger, className, onClick }: {
  icon: ReactNode; label: ReactNode; title?: string; off?: string; on?: boolean; keyName?: string; end?: ReactNode;
  danger?: boolean; className?: string; onClick: () => void;
}) {
  return (
    <button type="button" role={on === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={on} aria-disabled={!!off || undefined}
      className={`menu-item${danger ? " danger" : ""}${className ? ` ${className}` : ""}`} title={off ?? title} data-key={keyName} onClick={off ? undefined : onClick}>
      <span className="menu-icon" aria-hidden>{icon}</span>
      <span className="menu-label">{label}</span>
      {end}
      {on !== undefined && <span className={`tm-switch${on ? " on" : ""}`} aria-hidden />}
      {keyName && <kbd aria-hidden>{keyName}</kbd>}
    </button>
  );
}

/** The share of its memory the chat uses, from the last check; nothing before the first one. */
export function ContextShare({ slug, id, kind }: { slug: string; id: string; kind?: "ticket" | "chat" }) {
  const share = useChatMemory(slug, id, true, kind);
  return share && <span className="menu-value">{share}</span>;
}
