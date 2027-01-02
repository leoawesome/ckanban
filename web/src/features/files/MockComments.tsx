import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, NotStarted } from "../../lib/api";
import { CloseIcon } from "../../components/icons";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal, ModalCancel } from "../../components/Modal";
import { dismissToast, toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { useFocusTrap, useLayer } from "../../lib/layers";
import { changeComments, deleteComment, sendComments, useComments, useSending } from "./commentStore";
import { CK, MAX_COMMENTS, MAX_NOTE, mockKey, mockMessage, newMarkId, partLabel, readFrame, sendLabel, sentLabel, type MockComment, type MockPart, type PartRect, type ToFrame } from "./mockParts";
import { withComments } from "./mockFrame";

/** Space between the part and the editor, and between the editor and the window's edge. */
const GAP = 8;

export type Numbered = MockComment & { n: number };
interface Editing { id: string | null; part: MockPart; rect: PartRect | null }

export interface FrameComments {
  frame: RefObject<HTMLIFrameElement>;
  /** The page with the picking script in it (null while it loads). */
  doc: string | undefined;
  on: boolean;
  setOn: (on: boolean) => void;
  list: Numbered[];
  missing: ReadonlySet<string>;
  /** Nothing can be changed now (they are being sent). */
  locked: boolean;
  edit: (id: string) => void;
  remove: (id: string) => void;
  /** Runs `go`, which leaves this page. With a half-written comment open it asks first, and runs only on Discard. */
  leave: (go: () => void) => void;
  /** The open editor; draw it anywhere in the view. */
  editor: ReactNode;
}

/**
 * Comments on the page in a sealed frame: the switch's state, the messages to and from the picking script, and the
 * editor. Where they are kept is the caller's: `save` adds or changes one, `remove` drops one.
 */
export function useFrameComments({ html, file, list, save, remove, locked = false }: {
  html: string | undefined;
  /** Which page it is: another one closes the editor. */
  file: string | null;
  list: Numbered[];
  save: (c: MockComment) => void;
  remove: (id: string) => void;
  locked?: boolean;
}): FrameComments {
  const frame = useRef<HTMLIFrameElement>(null);
  const [on, setOn] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  // Counts the pages that said they are ready: each needs to be told everything again.
  const [ready, setReady] = useState(0);
  const doc = useMemo(() => (html === undefined ? undefined : withComments(html)), [html]);
  /** Words typed in the open editor and not added yet. */
  const typed = useRef(false);
  /** What "Discard" goes on to, while the question about a half-written comment is open. */
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);

  useEffect(() => {
    setEditing(null);
    setLeaving(null);
    setMissing(new Set());
    typed.current = false;
  }, [file]);

  const tell = (m: Omit<ToFrame, "ck">) => frame.current?.contentWindow?.postMessage({ ck: CK, ...m }, "*");

  const now = useRef({ list, save, locked, editing });
  now.current = { list, save, locked, editing };
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // The page in the frame is untrusted: only this frame, and only the shapes readFrame knows, count.
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = readFrame(e.data);
      if (!m) return;
      const { list, save, locked, editing } = now.current;
      if (m.type === "ready") setReady((n) => n + 1);
      else if (m.type === "done") setOn(false);
      else if (m.type === "parts") {
        const ours = new Set(list.map((c) => c.id));
        setMissing(new Set(m.missing.filter((id) => ours.has(id))));
        if (!locked) for (const { id, selector } of m.moved) {
          const c = list.find((x) => x.id === id);
          if (c && c.selector !== selector) save({ ...bare(c), selector });
        }
      } else if (locked) return;
      // Words in the open editor aren't lost to a tap on another part: they are added or cancelled first.
      else if (editing && typed.current) document.querySelector<HTMLElement>(".mc-note")?.focus();
      else if (m.type === "pick") {
        if (list.length >= MAX_COMMENTS) toast(`${MAX_COMMENTS} comments is the most for one message. Send these first.`);
        else setEditing({ id: null, part: m.part, rect: m.rect });
      } else {
        const c = list.find((x) => x.id === m.id);
        if (c) setEditing({ id: c.id, part: c, rect: m.rect });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const shown = JSON.stringify(list.map(({ id, n, selector, key }) => ({ id, n, selector, key })));
  const at = editing ? editing.id ?? "new" : null;
  useEffect(() => {
    if (!ready) return;
    const css = getComputedStyle(document.documentElement);
    const color = (name: string) => css.getPropertyValue(name).trim();
    tell({ type: "show", on: on && !locked, list: JSON.parse(shown), at, look: { pin: color("--pin"), onPin: color("--on-color"), pick: color("--pick") } });
  }, [ready, on, locked, shown, at]);

  // Escape stops picking first, then closes what is around it.
  useLayer(() => setOn(false), { active: on, escapeOnly: true, skipInInputs: true });

  // The page can take the keyboard by itself, and would then get the letters meant for the comment: it goes straight back.
  const writing = !!editing;
  useEffect(() => {
    if (!writing) return;
    let away = false;
    const back = () => {
      const note = document.querySelector<HTMLElement>(".mc-note");
      // Another window or tab is the user's own doing: then the document has no focus at all.
      if (!away || !note || !document.hasFocus()) return;
      note.blur(); // it can still count as focused here while the frame gets the keys
      note.focus();
    };
    const onBlur = () => { away = true; setTimeout(back); }; // where the focus went shows only after this event
    const onFocus = () => { away = false; };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [writing]);

  const close = () => { typed.current = false; setLeaving(null); setEditing(null); };
  const leave = (go: () => void) => {
    if (!editing || !typed.current) {
      close();
      return go();
    }
    // Cancel gives the keyboard back to what had it when the question opened: the words, not the button just pressed.
    document.querySelector<HTMLElement>(".mc-note")?.focus();
    setLeaving({ go });
  };
  const edit = (id: string) => {
    const c = list.find((x) => x.id === id);
    if (!c || locked) return;
    // The page scrolls to the part and says where it is; without a part the editor opens by itself.
    if (missing.has(id) || !ready) setEditing({ id, part: c, rect: null });
    else tell({ type: "open", id });
  };
  const old = editing?.id ? list.find((c) => c.id === editing.id) : undefined;
  const editor = editing && (
    <CommentEditor key={editing.id ?? `new ${editing.part.selector} ${editing.part.key}`} part={editing.part} note={old?.note ?? ""} old={!!old}
      place={() => {
        const box = frame.current?.getBoundingClientRect();
        return box ? { box, rect: editing.rect } : null;
      }}
      onTyped={(dirty) => { typed.current = dirty; }} onClose={close}
      leaving={!!leaving} onStay={() => setLeaving(null)} onLeave={() => { close(); leaving?.go(); }}
      onSave={(note) => {
        const { kind, words, near, selector, key } = editing.part;
        save(old ? { ...bare(old), note } : { id: newMarkId(), kind, words, near, selector, key, note });
        close();
      }}
      onDelete={() => { if (old) remove(old.id); close(); }} />
  );
  return { frame, doc, on, setOn, list, missing, locked, edit, remove, leave, editor };
}

const bare = ({ n: _, ...c }: Numbered): MockComment => c;

/** Deletes a comment and says so, with Undo. `back` runs after an Undo. */
export function deleteWithUndo(key: string, id: string, back?: () => void) {
  const undo = deleteComment(key, id);
  if (!undo) return;
  // `same`: two comments deleted one after the other each keep their Undo.
  const offer = (text: string) => toast(text, { same: `comment ${id}`, action: { label: "Undo", run: () => {
    if (undo()) back?.();
    else offer(`${MAX_COMMENTS} comments is the most for one message. Send these first, then Undo.`);
  } } });
  offer("Comment deleted");
}

/** The comments on a file: kept in the browser until the board has taken the message that carries them. */
export function useFileComments({ slug, chatId, file, html }: {
  slug: string;
  /** The ticket whose chat gets the message. */
  chatId: string;
  /** The file's full path, as the message names it. */
  file: string | null;
  html: string | undefined;
}) {
  const key = file === null ? null : mockKey(slug, chatId, file);
  const saved = useComments(key);
  const list = useMemo(() => saved.map((c, i) => ({ ...c, n: i + 1 })), [saved]);
  const sending = useSending(key);
  const save = useCallback((c: MockComment) => {
    if (key) changeComments(key, (all) => (all.some((x) => x.id === c.id) ? all.map((x) => (x.id === c.id ? c : x)) : [...all, c]));
  }, [key]);
  const remove = useCallback((id: string) => { if (key) deleteWithUndo(key, id); }, [key]);
  const c = useFrameComments({ html, file: key, list, save, remove, locked: sending });

  const failed = useRef(0);
  const send = async () => {
    if (!key || file === null) return;
    try {
      const n = await sendComments(key, (list) => mockMessage(file, list, c.missing), (text, requestId, own) => api.chat(slug, chatId, text, { typed: false, own, requestId }));
      if (!n) return;
      dismissToast(failed.current);
      toast(sentLabel(n), { tone: "ok" });
    } catch (e) {
      if (!(e instanceof NotStarted)) failed.current = toast(`Comments not sent: ${e instanceof Error ? e.message : e}`, { tone: "error" });
    }
  };
  return { ...c, sending, send };
}

/** The switch: while it is on, a tap on the page picks a part instead of using it. */
export function CommentSwitch({ c, className = "btn small" }: { c: FrameComments; className?: string }) {
  return (
    <button type="button" className={`${className} mc-switch${c.on ? " primary" : ""}`} aria-pressed={c.on} disabled={c.doc === undefined || c.locked}
      title={c.on ? "Stop picking parts (Esc)" : "Point at parts of this page and say what to change"} onClick={() => c.setOn(!c.on)}>
      {c.on ? "Commenting" : "Comment"}
    </button>
  );
}

export const PICK_HINT = "Tap a part of the page to comment on it";

/** The comments as a row of small cards: a tap opens one, the cross deletes it. `round`: the number stands in a circle, like its mark on the page. */
export function CommentCards({ c, list = c.list, round = false, where }: {
  c: Pick<FrameComments, "list" | "missing" | "locked" | "edit" | "remove">; list?: Numbered[]; round?: boolean;
  /** More about where the part is (its page), after its name. */
  where?: (c: Numbered) => string;
}) {
  return (
    <ul className="mc-cards" aria-label="Comments">
      {list.map((x) => {
        const gone = c.missing.has(x.id);
        return (
          <li key={x.id} className="mc-card">
            <button type="button" className="mc-open" disabled={c.locked} onClick={() => c.edit(x.id)} title={x.note}>
              {round && <i className="mc-num">{x.n}</i>}
              <b>{!round && `${x.n}. `}{x.note}</b>
              <span className={gone ? "mc-gone" : undefined}>{gone ? "This part isn't on the page now" : `${partLabel(x)}${where?.(x) ?? ""}`}</span>
            </button>
            <button type="button" className="mc-x" disabled={c.locked} aria-label={`Delete comment ${x.n}`} onClick={() => c.remove(x.id)}><CloseIcon size={12} /></button>
          </li>
        );
      })}
    </ul>
  );
}

/** Under the page: the comments and Send. Only while picking, or while there are comments to send. */
export function CommentBar({ c }: { c: ReturnType<typeof useFileComments> }) {
  if (!c.on && !c.list.length) return null;
  return (
    <div className="mc-bar">
      {c.list.length > 0 && <CommentCards c={c} />}
      <div className="mc-send">
        {!c.list.length && <span className="muted small">{PICK_HINT}</span>}
        <button type="button" className="btn primary" disabled={!c.list.length || c.sending} onClick={() => void c.send()}>{c.sending ? "Sending…" : sendLabel(c.list.length)}</button>
      </div>
    </div>
  );
}

interface EditorProps {
  part: MockPart;
  note: string;
  /** It changes a comment that is there (Save, Delete). */
  old: boolean;
  /** Where the frame stands in the window, and the part in the frame. */
  place: () => { box: DOMRect; rect: PartRect | null } | null;
  onTyped: (dirty: boolean) => void;
  onSave: (note: string) => void;
  onDelete: () => void;
  onClose: () => void;
  /** The page around it is being left: asks about the typed words. */
  leaving?: boolean;
  onStay?: () => void;
  onLeave?: () => void;
}

/** Writing one comment: a bottom sheet on a phone, a small window by the part on a computer. */
export function CommentEditor(props: EditorProps) {
  const phone = usePhone();
  const [note, setNote] = useState(props.note);
  const dirty = note.trim() !== props.note.trim();
  useEffect(() => { props.onTyped(dirty); }, [dirty]);
  const save = () => { if (note.trim()) props.onSave(note.trim()); };
  // Keys, taps and swipes here must not reach the ticket panel or the form around the page.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const fields = (cancel: ReactNode) => (
    <div className="mc-form">
      <div className="mc-part">{partLabel(props.part)}</div>
      <label>
        Your comment
        <textarea className="mc-note" autoFocus rows={3} maxLength={MAX_NOTE} value={note} placeholder="e.g. Make this shorter" onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) { e.preventDefault(); save(); } }} />
      </label>
      <div className="mc-acts">
        {props.old && <button type="button" className="btn ghost danger mc-del" onClick={props.onDelete}>Delete</button>}
        {cancel}
        <button type="button" className="btn primary" disabled={!note.trim()} onClick={save}>{props.old ? "Save" : "Add comment"}</button>
      </div>
    </div>
  );
  return createPortal(
    <div onClick={stop} onKeyDown={stop} onPointerDown={stop} onTouchStart={stop}>
      {phone
        ? <>
          <Modal title="Comment" onClose={props.onClose} guard={dirty} className="mc-sheet">{fields(<ModalCancel className="btn" />)}</Modal>
          {props.leaving && <DiscardDraft onCancel={props.onStay!} onConfirm={props.onLeave!} />}
        </>
        : <EditorWindow {...props} guard={dirty}>{(cancel) => fields(<button type="button" className="btn" onClick={cancel}>Cancel</button>)}</EditorWindow>}
    </div>,
    document.body,
  );
}

export function DiscardDraft({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  return (
    <ConfirmDialog title="Discard draft?" confirmLabel="Discard" onCancel={onCancel} onConfirm={onConfirm}>
      <p>What you typed here will be lost.</p>
    </ConfirmDialog>
  );
}

/** `guard`: there are typed words to lose, so Escape and Cancel ask first, as `Modal` does on a phone. */
function EditorWindow({ part, place, onClose, leaving, onStay, onLeave, guard, children }: EditorProps & { guard: boolean; children: (cancel: () => void) => ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  const tryClose = () => (guard ? setAsking(true) : onClose());
  useLayer(tryClose);
  useFocusTrap(box);
  useLayoutEffect(() => {
    // Decided once, so the window doesn't jump over the part while its text grows.
    let under: boolean | null = null;
    const put = () => {
      const el = box.current, at = place();
      if (!el || !at) return;
      const w = el.offsetWidth, h = el.offsetHeight;
      const clamp = (n: number, max: number) => Math.max(GAP, Math.min(max - GAP, n));
      // Under the part, else above it, else over it; without a part in the frame's middle.
      const r = at.rect ?? { x: (at.box.width - w) / 2, y: at.box.height / 3, w: 0, h: 0 };
      const top = at.box.top + Math.max(0, r.y), bottom = at.box.top + Math.min(at.box.height, r.y + r.h);
      under ??= bottom + GAP + h <= innerHeight - GAP;
      const y = under ? bottom + GAP : top - GAP - h;
      el.style.left = `${clamp(at.box.left + r.x, innerWidth - w)}px`;
      el.style.top = `${clamp(y < GAP ? (innerHeight - h) / 2 : y, innerHeight - h)}px`;
    };
    put();
    const again = () => { under = null; put(); };
    window.addEventListener("resize", again);
    const grows = new ResizeObserver(put);
    grows.observe(box.current!);
    return () => {
      window.removeEventListener("resize", again);
      grows.disconnect();
    };
  }, []);
  return (
    <div ref={box} className="mc-editor" role="dialog" aria-label={`Comment on ${partLabel(part)}`} tabIndex={-1}>
      {children(tryClose)}
      {/* Inside the window: it stands above the layer the shared question has. */}
      {leaving ? <DiscardDraft onCancel={onStay!} onConfirm={onLeave!} />
        : asking && <DiscardDraft onCancel={() => setAsking(false)} onConfirm={onClose} />}
    </div>
  );
}
