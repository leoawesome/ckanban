import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Modal } from "../../components/Modal";
import { CheckIcon } from "../../components/icons";
import { useFocusTrap, useLayer } from "../../lib/layers";
import type { WebField } from "./webTalk";

/** The field's words go to the page at most this often while the user types. */
const FILL_MS = 150;
/** Kinds whose own window in Chrome isn't in the picture: the board shows its own control, on a computer too. */
const PICKED = ["select", "date", "time", "datetime-local", "month", "week", "color"];
export const isPicked = (f: WebField) => PICKED.includes(f.kind);
/** Fields a person writes in. Ticks, sliders and buttons are used on the page itself. */
const TYPED = ["text", "textarea", "search", "email", "tel", "url", "number", "password", "contenteditable", ""];
export const isTyped = (f: WebField) => TYPED.includes(f.kind) || f.password || f.multiline;

interface Props {
  field: WebField;
  fill: (text: string) => void;
  choose: (index: number) => void;
  /** Return on the keyboard: the page gets it too, as on any phone. */
  enter: () => void;
  onClose: () => void;
  /** Stands right above the box: the saved logins for this field. */
  above?: ReactNode;
}

const nameOf = (f: WebField) => f.label || (f.kind === "select" ? "Pick one" : f.password ? "Password" : "Type here");

/** The box under the page on a phone: what is written goes into the page's field at once. */
export function TypingBox({ field, fill, enter, onClose, above }: Props) {
  const [text, setText] = useState(field.value);
  const box = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const wait = useRef<{ timer: ReturnType<typeof setTimeout> | null; text: string | null }>({ timer: null, text: null });
  const now = useRef(fill);
  now.current = fill;
  const flush = () => {
    const w = wait.current;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    if (w.text !== null) now.current(w.text);
    w.text = null;
  };
  // Also when another tap closes the box.
  useEffect(() => flush, []);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);
  useLayer(onClose);
  const change = (v: string) => {
    setText(v);
    wait.current.text = v;
    wait.current.timer ??= setTimeout(flush, FILL_MS);
  };
  const picked = isPicked(field);
  const type = picked ? field.kind : field.password ? "password" : ["email", "tel", "url", "number", "search"].includes(field.kind) ? field.kind : "text";
  const shared = {
    ref: box, id: "wv-type", value: text, autoComplete: "off", autoCorrect: "off", spellCheck: false,
    onChange: (e: { target: { value: string } }) => change(e.target.value),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.nativeEvent.isComposing || field.multiline) return;
      e.preventDefault();
      flush();
      if (!picked) enter();
      onClose();
    },
  };
  return (
    <>
      {above}
      <div className="wv-type">
        <label htmlFor="wv-type">{nameOf(field)}</label>
        {field.multiline ? <textarea {...shared} rows={3} className={field.password ? "secret" : undefined} /> : <input {...shared} type={type} enterKeyHint={picked ? "done" : "go"} autoCapitalize={type === "text" ? undefined : "off"} />}
        <button type="button" className="btn primary" onClick={() => { flush(); onClose(); }}>Done</button>
      </div>
    </>
  );
}

/** A list, date or colour: beside the place the user clicked, on a phone a bottom sheet (a list) or the box under the page. */
export function PickBox(props: Props & { phone: boolean; at: { x: number; y: number } | null }) {
  const { field, phone, onClose, at } = props;
  const list = field.kind === "select" && <Options {...props} />;
  if (phone) return list ? <Modal title={nameOf(field)} onClose={onClose}>{list}</Modal> : <TypingBox {...props} />;
  return <Popup label={nameOf(field)} at={at} onClose={onClose}>{list || <TypingBox {...props} />}</Popup>;
}

function Options({ field, choose, onClose }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const was = field.options.findIndex((o) => o.selected || (!!field.value && o.label === field.value));
  useEffect(() => {
    const all = [...box.current!.querySelectorAll<HTMLElement>("[role=option]")];
    (all[was] ?? all[0])?.focus();
  }, []);
  return (
    <div ref={box} className="wv-options" role="listbox" aria-label={nameOf(field)}
      onKeyDown={(e) => {
        const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=option]:not(:disabled)")], i = all.indexOf(document.activeElement as HTMLElement);
        const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        all[Math.max(0, Math.min(all.length - 1, to))]?.focus();
      }}>
      {field.options.map((o, i) => (
        <button key={i} type="button" role="option" aria-selected={i === was} disabled={o.disabled} className="menu-item" onClick={() => { choose(i); onClose(); }}>
          <span className="menu-label">{o.label || "(empty)"}</span>
          {i === was && <CheckIcon size={14} />}
        </button>
      ))}
      {!field.options.length && <p className="muted small">This list is empty.</p>}
    </div>
  );
}

function Popup({ label, at, onClose, children }: { label: string; at: { x: number; y: number } | null; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayer(onClose);
  useFocusTrap(box);
  useLayoutEffect(() => {
    const el = box.current!;
    const inside = (v: number, size: number, max: number) => Math.max(8, Math.min(max - size - 8, v));
    el.style.left = `${inside(at?.x ?? (innerWidth - el.offsetWidth) / 2, el.offsetWidth, innerWidth)}px`;
    el.style.top = `${inside((at?.y ?? innerHeight / 3) + 8, el.offsetHeight, innerHeight)}px`;
  }, []);
  useClickAway(box, onClose);
  return <div ref={box} className="wv-pop" role="dialog" aria-label={label} tabIndex={-1}>{children}</div>;
}

function useClickAway(box: RefObject<HTMLElement | null>, close: () => void) {
  const fn = useRef(close);
  fn.current = close;
  useEffect(() => {
    const down = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) fn.current(); };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, []);
}
