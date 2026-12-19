import { SheetsInPage } from "../../components/Modal";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { MeetingHistory } from "../huddle/huddle";
import type { Huddle, Profile, Ticket } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { FilesView } from "../files/FilesView";
import { ChevronLeftIcon, CloseIcon, MoreIcon } from "../../components/icons";
import { isTyping } from "../../app/keynav";
import { useLayer } from "../../lib/layers";
import { MenuSheet } from "../../components/MenuSheet";
import { PANEL_MIN, panelLabel, panelPlace, PANELS, whereHint, type PanelId } from "../../app/panelState";
import { TeamTab, type HuddleSeed, type TeamRequest } from "../team/Team";
import { TerminalView } from "../browsers/TerminalView";
import type { Panels } from "../../hooks/usePanels";

/** What the floating panel and the phone's panel screen need from the App. */
export interface PanelsProps {
  profile: Profile;
  /** The daemon can run a terminal. */
  pty: boolean;
  panels: Panels;
  /** The ticket open in the ticket panel: Terminal and Files work in its copy of the folder. */
  ticket: Ticket | null;
  /** Put the keyboard in this panel; `n` changes for each request. */
  focus: { id: PanelId; n: number } | null;
  /** Typed into the Terminal and run (e.g. from Connections); `n` changes for each new request. */
  command: { text: string; n: number } | null;
  onCommandSent: () => void;
  /** What the Team shows (the new-teammate editor, the huddles…); `n` changes for each new request. */
  teamRequest: { team: TeamRequest; n: number } | null;
  huddles: Huddle[];
  meetingHistory: MeetingHistory;
  onOpenHuddle: (ticketId: string, huddleId?: string) => void;
  onOpenTicket: (id: string) => void;
  onStartHuddle: (seed: HuddleSeed) => void;
}

/** Where the keyboard lands when a panel opens (the Terminal focuses itself): the first match in its body. */
const FOCUS_ON_OPEN: Record<Exclude<PanelId, "terminal">, string[]> = {
  files: [".tree-row.selected", ".tree-row", ".file-filter input"],
  team: ["[role=tablist] [aria-selected=true]", "button"],
};
/** Terminals kept connected (hidden) for the folders visited last, so switching back shows the same screen at once. */
const KEEP_TERMINALS = 4;

/**
 * Focuses the first match of `selectors` in `root()` once the panel's content is there. Content may still be loading
 * (and re-render, dropping focus to the page): for a moment, look again on each frame, and focus again when focus fell
 * back to the page. Focus the user moved elsewhere is left alone.
 */
function useLandFocus(n: number | null | undefined, root: () => HTMLElement | null | undefined, selectors: () => string[] | null) {
  useEffect(() => {
    if (!n) return;
    const sels = selectors();
    if (!sels) return;
    const until = performance.now() + 1500;
    let frame = 0;
    let landed = false;
    const land = () => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (!landed || lost) {
        const el = root();
        const hit = el ? sels.map((s) => el.querySelector<HTMLElement>(s)).find(Boolean) : null;
        if (hit) {
          hit.focus({ preventScroll: true });
          landed = true;
        }
      }
      if (performance.now() < until) frame = requestAnimationFrame(land);
    };
    frame = requestAnimationFrame(land);
    return () => cancelAnimationFrame(frame);
  }, [n]);
}

/**
 * The one panel (Team, Terminal or Files) floating over the board on computers: on the right, or just left of the
 * open ticket panel (`ticketWidth`). The board keeps its full width under it, undimmed and clickable. Drag its left
 * edge to change its width (saved per board). Each panel stays mounted (hidden) once opened, so switching or closing
 * stops nothing: the shell keeps running, Team and Files keep where they were. Esc in it (not in the Terminal) first
 * leaves a text box, then closes it; Esc on the board closes it too, after the ticket panel.
 */
export default function SidePanels(props: PanelsProps & { windowWidth: number; ticketWidth: number; top: number }) {
  const { panels, windowWidth, ticketWidth, top } = props;
  const { open } = panels.state;
  const aside = useRef<HTMLElement>(null);
  // The panels opened so far, kept mounted.
  const [seen, setSeen] = useState<PanelId[]>(open ? [open] : []);
  if (open && !seen.includes(open)) setSeen([...seen, open]);

  const place = panelPlace(panels.state.width, windowWidth, ticketWidth);
  // Width: drag the left edge (or ←/→ on it, Shift for bigger steps); double-click resets. Saved when the drag ends.
  const [drag, setDrag] = useState<number | null>(null);
  const width = drag ?? place.width;
  const fit = (w: number) => panelPlace(w, window.innerWidth, ticketWidth).width;
  const edge = {
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault();
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
      setDrag(place.width);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (drag !== null) setDrag(fit(window.innerWidth - place.right - e.clientX));
    },
    onPointerUp: () => {
      if (drag === null) return;
      panels.setWidth(drag);
      setDrag(null);
    },
    onDoubleClick: () => panels.setWidth(null),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const step = e.shiftKey ? 120 : 40;
      panels.setWidth(fit(place.width + (e.key === "ArrowLeft" ? step : -step)));
    },
  };
  useEffect(() => {
    if (drag === null) return;
    const stop = () => setDrag(null);
    window.addEventListener("blur", stop);
    return () => window.removeEventListener("blur", stop);
  }, [drag !== null]);

  // Closing gives the keyboard back to the ticket panel when one is open, else to the panel's top bar icon.
  const close = () => {
    const was = open;
    const inside = !!aside.current?.contains(document.activeElement);
    panels.close();
    if (!inside) return;
    const back = document.querySelector<HTMLElement>(".drawer-wrap .panel") ?? document.querySelector<HTMLElement>(`[data-panel-btn="${was}"]`);
    back?.focus({ preventScroll: true });
  };
  // Esc outside the panel (the board) closes it; the ticket panel, dialogs and menus above it close first.
  useLayer(close, { active: !!open, base: true, under: true });
  // Esc in the panel (not in the Terminal, where Esc belongs to the shell): first leaves a text box, keeping what was
  // typed; then closes the panel.
  const onEsc = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || (e.target as HTMLElement).closest(".xterm")) return;
    e.preventDefault();
    if (isTyping(e)) return aside.current?.focus({ preventScroll: true });
    close();
  };

  return (
    <aside ref={aside} className={`side-panels${drag !== null ? " resizing" : ""}`} style={{ width, right: place.right, top }} hidden={!open}
      aria-label={open ? `${panelLabel(open)} panel` : "Panel"} tabIndex={-1} onKeyDown={onEsc}>
      <div className="side-panels-resize" role="separator" aria-orientation="vertical" aria-label="Resize the panel" tabIndex={0}
        aria-valuenow={width} aria-valuemin={PANEL_MIN} title="Drag (or ←→) to resize · double-click to reset" {...edge}
        onPointerCancel={edge.onPointerUp} />
      {PANELS.filter((p) => seen.includes(p.id)).map((p) => (
        <PanelFrame key={p.id} id={p.id} props={props} visible={open === p.id} onClose={close} />
      ))}
    </aside>
  );
}

/** One panel: its header (name, where it works, ⋯, close) and its content; hidden while another one shows. */
function PanelFrame({ id, props, visible, onClose }: { id: PanelId; props: PanelsProps; visible: boolean; onClose: () => void }) {
  const { ticket } = props;
  const label = panelLabel(id);
  const where = whereHint(id, ticket);
  const body = useRef<HTMLDivElement>(null);
  const actions = usePanelActions(id, props);
  const focusN = props.focus?.id === id ? props.focus.n : null;
  useLandFocus(id === "terminal" ? null : focusN, () => body.current, () => (id === "terminal" ? null : FOCUS_ON_OPEN[id]));
  return (
    <section className="sp-panel" hidden={!visible} aria-label={`${label} panel`} data-panel={id}>
      <div className="sp-head">
        <h2 className="sp-title" title={where ? `${label} · works in the ${where}${ticket && where === "ticket copy" ? ` of “${ticket.title}”` : ""}` : label}>
          <span className="sp-label">{label}</span>
          {where && <span className="sp-where">{where}{ticket && where === "ticket copy" ? ` · ${ticket.title}` : ""}</span>}
        </h2>
        <PanelMenu label={label} items={actions.menu} />
        <button className="icon-btn sp-icon" onClick={onClose} aria-label={`Close ${label}`}
          title={`Close ${label} (Esc)${id === "terminal" ? ". The shell keeps running." : ""}`}>
          <CloseIcon size={16} />
        </button>
      </div>
      <div className="sp-body" ref={body}>
        <PanelBody id={id} props={props} visible={visible} extra={actions} />
      </div>
      {actions.dialogs}
    </section>
  );
}

type MenuItem = { label: string; onSelect: () => void };

/** A panel's own actions: in its ⋯ menu (Restart the shell, Refresh…) and the counters its content reacts to. */
function usePanelActions(id: PanelId, props: PanelsProps) {
  const [restart, setRestart] = useState(0);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [team, setTeam] = useState<{ team: TeamRequest; n: number } | null>(null);
  const menu: MenuItem[] = id === "terminal" && props.pty ? [{ label: "Restart the shell…", onSelect: () => setConfirmRestart(true) }]
    : id === "files" ? [{ label: "Refresh", onSelect: () => setRefresh((n) => n + 1) }]
    : id === "team" ? [
      { label: "Past meetings", onSelect: () => setTeam({ team: { action: "huddles" }, n: Date.now() }) },
      { label: "New teammate…", onSelect: () => setTeam({ team: { action: "new" }, n: Date.now() }) },
    ] : [];
  const folder = props.ticket?.worktree ? "this ticket's copy of the folder" : "the board folder";
  return {
    restart, refresh, team, menu,
    dialogs: confirmRestart ? (
      <ConfirmDialog title="Restart the shell?" confirmLabel="Restart" busyLabel="Restarting…"
        onCancel={() => setConfirmRestart(false)} onConfirm={() => { setConfirmRestart(false); setRestart((n) => n + 1); }}>
        <p>Stops whatever is running in this terminal and starts a fresh shell in {folder}.</p>
      </ConfirmDialog>
    ) : null,
  };
}

/** The ⋯ menu in a panel's header. */
function PanelMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useLayer(() => {
    setOpen(false);
    button.current?.focus();
  }, { active: open });
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus());
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  if (!items.length) return null;
  const onKey = (e: React.KeyboardEvent) => {
    const list = [...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
    } else if (e.key === "Tab") setOpen(false);
  };
  return (
    <div className="sp-more" ref={root}>
      <button ref={button} className="icon-btn sp-icon" aria-label={`More for ${label}`} title="More" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}>
        <MoreIcon size={14} />
      </button>
      {open && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className="sp-menu" role="menu" onKeyDown={onKey}>
            {items.map((it) => (
              <button key={it.label} role="menuitem" className="menu-item" onClick={() => { setOpen(false); it.onSelect(); }}>
                <span className="menu-label">{it.label}</span>
              </button>
            ))}
          </div>
        </MenuSheet>
      )}
    </div>
  );
}

/** A panel's content. `visible`: on screen (not hidden behind another one or closed). */
function PanelBody({ id, props, visible, extra, phonePanel }: {
  phonePanel?: boolean;
  id: PanelId;
  props: PanelsProps;
  visible: boolean;
  extra: ReturnType<typeof usePanelActions>;
}) {
  const { profile, ticket } = props;
  const slug = profile.slug;
  // Terminal and Files work in the open ticket's copy of the folder, else the board folder.
  const folder = ticket?.worktree ? ticket.id : null;
  if (id === "terminal") {
    if (!props.pty) return <PtyUnsupported />;
    return <TerminalPanel slug={slug} folder={folder} active={visible} focus={props.focus?.id === "terminal" ? props.focus.n : 0}
      restart={extra.restart} command={props.command} onCommandSent={props.onCommandSent} />;
  }
  if (id === "files") return <FilesView key={`${slug}:${folder ?? ""}`} slug={slug} ticket={folder} refreshSignal={extra.refresh} phonePanel={phonePanel} narrow />;
  const request = extra.team && (!props.teamRequest || extra.team.n > props.teamRequest.n) ? extra.team : props.teamRequest;
  return (
    <SheetsInPage.Provider value><TeamTab key={slug} slug={slug} boardName={profile.name} active={visible} openTicket={ticket ? { id: ticket.id, title: ticket.title } : null}
      onOpenHuddle={props.onOpenHuddle} onOpenTicket={props.onOpenTicket} request={request ? { ...request.team, n: request.n } : null}
      onStartHuddle={props.onStartHuddle} huddles={props.huddles} meetingHistory={props.meetingHistory} /></SheetsInPage.Provider>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="sp-empty">{children}</div>;
}

function PtyUnsupported() {
  return (
    <Empty>
      The terminal needs Bun 1.3.5 or newer on the machine running the board. Run <code>brew upgrade bun</code>, then <code>ckanban restart</code>.
    </Empty>
  );
}

/**
 * Terminals for the folders visited last: the open ticket's copy or the board folder. Switching tickets hides one and
 * shows (or connects) the other; nothing is stopped, the shells keep running on the server (one per folder), and a
 * folder visited long ago reconnects to its still-running shell, which replays its recent output.
 */
function TerminalPanel({ slug, folder, active, focus, restart, command, onCommandSent }: {
  slug: string;
  /** The ticket whose copy the shell runs in; null: the board folder. */
  folder: string | null;
  active: boolean;
  focus: number;
  restart: number;
  command: { text: string; n: number } | null;
  onCommandSent: () => void;
}) {
  const key = folder ?? "";
  const [kept, setKept] = useState<string[]>([key]);
  const list = kept.includes(key) ? kept : [key, ...kept].slice(0, KEEP_TERMINALS);
  if (list !== kept) setKept(list);
  // Restart and focus requests go to the terminal shown when they're made, never to one shown later.
  const [restarts, setRestarts] = useState<Record<string, number>>({});
  const [focusFor, setFocusFor] = useState<{ key: string; n: number }>({ key, n: 0 });
  const keyRef = useRef(key);
  keyRef.current = key;
  useEffect(() => {
    if (restart) setRestarts((r) => ({ ...r, [keyRef.current]: (r[keyRef.current] ?? 0) + 1 }));
  }, [restart]);
  useEffect(() => {
    if (focus) setFocusFor({ key: keyRef.current, n: focus });
  }, [focus]);
  return (
    <div className="sp-terminals">
      {list.map((k) => (
        <div key={`${slug}:${k}`} className="sp-terminal" hidden={k !== key}>
          <TerminalView slug={slug} ticket={k || null} active={active && k === key} focusSignal={focusFor.key === k ? focusFor.n : 0}
            restartSignal={restarts[k] ?? 0} command={k === key ? command : null} onCommandSent={onCommandSent} />
        </div>
      ))}
    </div>
  );
}

/**
 * Phones: the panel picked in the More sheet fills the screen, one at a time, with Back to the board. Nothing runs on
 * from here once closed but the shell, which keeps running on the server and shows again when Terminal reopens.
 */
export function PhonePanels(props: PanelsProps & { shown: PanelId; onShow: (id: PanelId | null) => void }) {
  const { shown, onShow, ticket } = props;
  useLayer(() => onShow(null), { skipInInputs: true });
  const actions = usePanelActions(shown, props);
  const label = panelLabel(shown);
  const where = whereHint(shown, ticket);
  return (
    <div className="phone-panels" role="dialog" aria-modal="true" aria-label={`${label} panel`}>
      <div className="pp-top">
        <button className="icon-btn pp-btn" onClick={() => onShow(null)} aria-label="Back to the board"><ChevronLeftIcon size={20} /></button>
        <b className="pp-title">{label}</b>
        <PanelMenu label={label} items={actions.menu} />
        {!actions.menu.length && <span className="pp-btn" aria-hidden />}
      </div>
      {where && <div className="pp-where">{where}{ticket && where === "ticket copy" ? ` · ${ticket.title}` : ""}</div>}
      <div className="pp-body">
        <div className="pp-pane" key={shown}>
          <PanelBody phonePanel id={shown} props={props} visible extra={actions} />
        </div>
      </div>
      {actions.dialogs}
    </div>
  );
}
