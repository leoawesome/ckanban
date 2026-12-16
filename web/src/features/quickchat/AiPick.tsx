import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { FloatingAi } from "../../lib/api";
import { useLayer } from "../../lib/layers";
import { Modal } from "../../components/Modal";
import { CheckIcon, ChevronDownIcon, GripIcon } from "../../components/icons";
import { AvatarFace, useAvatar, useSavedAvatars } from "../avatar/AvatarFace";
import { aiBot, aiLine, aiName, moveItem, withFloating } from "./floatingAis";

/** One AI's face: its bot's look (Claude's fox for every Claude account, with the account letter in a corner). */
export function AiFace({ ai, size, letter = true }: { ai: Pick<FloatingAi, "kind" | "letter">; size: number; letter?: boolean }) {
  const look = useAvatar(aiBot(ai));
  return (
    <span className="ai-face-img" style={{ "--av": `${size}px` } as CSSProperties} aria-hidden>
      <AvatarFace look={look} size={size} flat={size < 40} />
      {letter && ai.letter && <span className="ai-letter">{ai.letter}</span>}
    </span>
  );
}

/** Closes a popover on Esc (one layer at a time) and on a press outside `root`. */
function usePopover(open: boolean, close: () => void, root: React.RefObject<HTMLElement | null>, alsoInside?: React.RefObject<HTMLElement | null>) {
  useLayer(close, { active: open });
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !alsoInside?.current?.contains(t)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
}

/**
 * The chat window's header button: the AI's face, name and a line under it; a click lists every AI on this Mac
 * (floating or not) to talk to instead, and "Choose which AIs float…".
 */
export function AiSwitch({ ai, ais, sub, onSwitch, onChoose, request }: {
  ai: FloatingAi | null;
  ais: FloatingAi[] | null;
  /** The line under the name (the open chat's title, else what the AI is). */
  sub: string;
  onSwitch: (id: string) => void;
  onChoose: () => void;
  /** Opens the list when it changes (⋯ "Chat with…"). */
  request?: number;
}) {
  const saved = useSavedAvatars();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  usePopover(open, () => { setOpen(false); button.current?.focus(); }, root);
  useEffect(() => {
    if (request) setOpen(true);
  }, [request]);
  useEffect(() => {
    if (open) requestAnimationFrame(() => (menu.current?.querySelector<HTMLElement>("[aria-checked=true]") ?? menu.current?.querySelector<HTMLElement>("[role^=menuitem]"))?.focus());
  }, [open]);
  const name = ai ? aiName(ai, saved) : "";
  const onKey = (e: React.KeyboardEvent) => {
    const list = [...(menu.current?.querySelectorAll<HTMLElement>("[role^=menuitem]") ?? [])];
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); list[(at + 1) % list.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(at - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === "Tab") setOpen(false);
  };
  return (
    <div className="ai-switch" ref={root}>
      <button ref={button} className="ai-who" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        title="Chat with another AI">
        {ai && <AiFace ai={ai} size={30} />}
        <span className="ai-who-text">
          <b>{name}</b>
          <small>{sub}</small>
        </span>
        <ChevronDownIcon size={12} aria-hidden />
      </button>
      {open && (
        <div className="inbox-menu ai-menu" role="menu" aria-label="Chat with" ref={menu} onKeyDown={onKey}>
          <div className="ai-menu-head">Chat with</div>
          {(ais ?? []).map((a) => (
            <button key={a.id} role="menuitemradio" aria-checked={a.id === ai?.id} className="menu-item ai-menu-row"
              onClick={() => { setOpen(false); if (a.id !== ai?.id) onSwitch(a.id); }}>
              <span className="ai-menu-check" aria-hidden>{a.id === ai?.id && <CheckIcon size={14} />}</span>
              <AiFace ai={a} size={28} />
              <span className="ai-row-text"><b>{aiName(a, saved)}</b><small>{a.floating ? "floating" : "not floating"}</small></span>
            </button>
          ))}
          <div className="menu-sep" role="separator" />
          <button role="menuitem" className="menu-item" onClick={() => { setOpen(false); onChoose(); }}>
            <span className="menu-label">Choose which AIs float…</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** Phone's Ask tab: a chip for each floating AI (a dot for a new reply) and Edit, which opens the chooser. */
export function AiChips({ ais, current, fresh, onPick, onEdit }: {
  ais: FloatingAi[];
  current: string;
  fresh: Set<string>;
  onPick: (id: string) => void;
  onEdit: () => void;
}) {
  const saved = useSavedAvatars();
  const row = useRef<HTMLDivElement>(null);
  // The picked chip stays in view when the row scrolls sideways.
  useEffect(() => {
    row.current?.querySelector<HTMLElement>(".ai-chip.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);
  return (
    <div className="ai-chips" ref={row} role="group" aria-label="Chat with">
      {ais.map((a) => {
        const name = aiName(a, saved);
        const dot = fresh.has(a.id);
        return (
          <button key={a.id} className={`ai-chip${a.id === current ? " on" : ""}`} aria-pressed={a.id === current}
            aria-label={dot ? `${name}, new reply` : name} onClick={() => onPick(a.id)}>
            <AiFace ai={a} size={32} letter={false} />
            <span className="ai-chip-name">{name}</span>
            {dot && <span className="ai-dot" aria-hidden />}
          </button>
        );
      })}
      <button className="ai-chip edit" onClick={onEdit} aria-haspopup="dialog" title="Choose which AIs float">Edit</button>
    </div>
  );
}

/**
 * Which AIs float: every AI on this Mac with an on/off switch, dragged by its handle (or moved with ↑ ↓ on it) to
 * change the order. App wide; only the switched-off ids are kept off, so a new AI floats with no step.
 * Computer: a box above the faces; phone: a sheet (Modal).
 */
export function FloatChooser({ ais, phone, onSave, onClose }: {
  ais: FloatingAi[];
  phone: boolean;
  onSave: (next: FloatingAi[]) => void;
  onClose: () => void;
}) {
  const saved = useSavedAvatars();
  // The order while a row is dragged (saved on release).
  const [drag, setDrag] = useState<{ id: string; list: FloatingAi[]; y: number; from: number } | null>(null);
  const list = drag?.list ?? ais;
  const rowH = useRef(56);
  const startDrag = (e: ReactPointerEvent<HTMLButtonElement>, i: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const row = e.currentTarget.closest<HTMLElement>(".ai-choose-row");
    if (row) rowH.current = row.getBoundingClientRect().height || rowH.current;
    setDrag({ id: ais[i].id, list: ais, y: e.clientY, from: i });
  };
  // The window is listened to while a row is dragged: the row itself moves in the page as the order changes, which
  // makes a browser let go of a captured pointer.
  const dragNow = useRef({ drag, ais, onSave });
  dragNow.current = { drag, ais, onSave };
  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      const { drag, ais } = dragNow.current;
      if (!drag) return;
      const to = drag.from + Math.round((e.clientY - drag.y) / rowH.current);
      const next = moveItem(ais, drag.from, to);
      if (next.some((a, i) => a.id !== drag.list[i]?.id)) setDrag({ ...drag, list: next });
    };
    const end = (e: PointerEvent) => {
      const { drag, ais, onSave } = dragNow.current;
      setDrag(null);
      if (drag && e.type === "pointerup" && drag.list.some((a, i) => a.id !== ais[i]?.id)) onSave(drag.list);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [dragging]);
  const keyMove = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    const d = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = moveItem(ais, i, i + d);
    if (next === ais) return;
    onSave(next);
    const id = ais[i].id;
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.ai-choose-row[data-id="${CSS.escape(id)}"] .ai-grip`)?.focus());
  };
  const rows: ReactNode = (
    <ul className="ai-choose-list">
      {list.map((a, i) => {
        const name = aiName(a, saved);
        return (
          <li key={a.id} data-id={a.id} className={`ai-choose-row${drag?.id === a.id ? " dragging" : ""}`}>
            <button type="button" className="ai-grip" aria-label={`Move ${name}: drag, or press ↑ ↓`} title="Drag to change the order"
              onPointerDown={(e) => startDrag(e, i)}
              onKeyDown={(e) => keyMove(e, i)}>
              <GripIcon size={16} />
            </button>
            <AiFace ai={a} size={32} />
            <span className="ai-row-text"><b>{name}</b><small>{aiLine(a)}</small></span>
            <input type="checkbox" role="switch" className="switch" checked={a.floating} aria-label={`Float ${name}`}
              onChange={(e) => onSave(withFloating(ais, a.id, e.target.checked))} />
          </li>
        );
      })}
    </ul>
  );
  const foot = <p className="ai-choose-foot">{phone
    ? "Same on every board and on your computer. With none on, the Ask tab opens the first one."
    : "Same on every board and on your phone. With none on, open a chat from ⋯ or press C."}</p>;
  if (phone) {
    return (
      <Modal title="Floating AIs" onClose={onClose} className="ai-choose-sheet">
        <p className="muted small ai-choose-lead">Pick who shows in the Ask tab. Drag to change the order.</p>
        {rows}
        {foot}
      </Modal>
    );
  }
  return <ChooserBox onClose={onClose}>{rows}{foot}</ChooserBox>;
}

/** The computer's chooser box, above the faces: Esc or a press outside (but on Edit) closes it. */
function ChooserBox({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  usePopover(true, onClose, root, { current: typeof document === "undefined" ? null : document.querySelector<HTMLElement>(".ai-edit") });
  useEffect(() => {
    root.current?.querySelector<HTMLElement>("input, button")?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="ai-choose" role="dialog" aria-label="Floating AIs" ref={root}>
      <h3 className="ai-choose-title">Floating AIs</h3>
      <p className="muted small ai-choose-lead">Pick who sits at the bottom right. Drag to change the order.</p>
      {children}
    </div>
  );
}
