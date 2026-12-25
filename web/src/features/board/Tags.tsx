import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, CloseIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import { normalizeTag, tagStyle, type TagCount } from "./tagText";

/** One tag as a colored `#name` chip; with onClick it filters the board (cards) instead of opening the ticket. */
export function TagChip({ name, onClick }: { name: string; onClick?: () => void }) {
  if (!onClick) return <span className="tag-chip" style={tagStyle(name)}>#{name}</span>;
  return (
    <button type="button" className="tag-chip" style={tagStyle(name)} title={`Show only tickets tagged ${name}`}
      // Not a drag, not a click on the card: just the filter.
      onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onClick(); }}>
      #{name}
    </button>
  );
}

type TagOption = TagCount & { create?: boolean };
/** At most this many tags in the "+ tag" list: the most used ones. Typing narrows among all of them. */
const LISTED = 50;

/** The list of tags under a field that keeps the focus: "+ tag" and the board's search. The arrows move `on`. */
export function TagMenu({ id, label, options, on, onHover, onPick }: {
  id?: string; label: string; options: TagOption[]; on: number; onHover: (i: number) => void; onPick: (name: string) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  // Inside what it would be cut off by (the ticket panel, a dialog, the window): it moves left as far as it must.
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.translate = "";
    let box = el.parentElement;
    while (box && getComputedStyle(box).overflowX === "visible") box = box.parentElement;
    const at = el.getBoundingClientRect();
    const edge = box?.getBoundingClientRect() ?? { left: 0, right: innerWidth };
    const over = Math.min(at.right + EDGE - Math.min(edge.right, innerWidth), at.left - edge.left - EDGE);
    if (over > 0) el.style.translate = `${-over}px 0`;
  });
  useEffect(() => { ref.current?.children[on]?.scrollIntoView?.({ block: "nearest" }); }, [on]);
  return (
    <span ref={ref} className="tag-menu" role="listbox" id={id} aria-label={label}>
      {options.map((o, i) => (
        <button type="button" key={o.name} id={id && `${id}-${i}`} role="option" tabIndex={-1} aria-selected={i === on} className={`tag-option${i === on ? " on" : ""}`}
          // Keep the field focused (no blur) so the pick lands.
          onMouseDown={(e) => e.preventDefault()} onMouseMove={() => { if (i !== on) onHover(i); }} onClick={() => onPick(o.name)}>
          <span className="tag-dot" style={tagStyle(o.name)} />
          {o.create ? <>Create “{o.name}”</> : o.name}
          {!!o.count && <span className="tag-count">{o.count}</span>}
        </button>
      ))}
    </span>
  );
}
/** Space kept between the list and that edge. */
const EDGE = 8;

/**
 * Tag editor (ticket panel, New schedule): chips with ✕, Claude's suggestions dashed with ✓ / ✕, and "+ tag",
 * an input that offers the board's tags (most used first) and "Create …" for a new name.
 */
export function TagEditor({ tags, suggested = [], known, onChange, onSuggested, disabled, openSignal = 0, onOpenChange }: {
  tags: string[];
  suggested?: string[];
  /** This board's tags with how many tickets have each. */
  known: TagCount[];
  onChange: (tags: string[]) => void;
  /** Keep or drop Claude's suggestions: the new suggestion list (kept ones also go through onChange). */
  onSuggested?: (suggested: string[]) => void;
  disabled?: boolean;
  /** Each new value opens the "+ tag" input and focuses it (the New ticket form's # Tag button). */
  openSignal?: number;
  /** The "+ tag" input opened or closed. */
  onOpenChange?: (open: boolean) => void;
}) {
  // Edits build on this local copy, not on the props: a second quick add must not overwrite the first while the
  // board's live update for it is still on its way. A new value from the board (another tab, Claude) replaces it.
  const [list, setList] = useState(tags);
  const [sugg, setSugg] = useState(suggested);
  useEffect(() => setList(tags), [tags.join()]);
  useEffect(() => setSugg(suggested), [suggested.join()]);
  const change = (next: string[]) => { setList(next); onChange(next); };
  const changeSuggested = (next: string[]) => { setSugg(next); onSuggested?.(next); };

  const [open, setOpen] = useState(openSignal > 0);
  useEffect(() => {
    if (!openSignal) return;
    setOpen(true);
    inputRef.current?.focus();
  }, [openSignal]);
  const openRef = useRef(open);
  useEffect(() => {
    if (openRef.current !== open) onOpenChange?.(open);
    openRef.current = open;
  }, [open]);
  const [draft, setDraft] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const typed = normalizeTag(draft);
  // An exact match comes first, else "Create …", then the board's tags containing the text (most used first).
  const exact = known.find((k) => k.name === typed);
  const options = [
    ...(typed && !list.includes(typed) ? [exact ?? { name: typed, count: 0, create: true }] : []),
    ...known.filter((k) => !list.includes(k.name) && k.name !== typed && (!typed || k.name.includes(typed))).slice(0, LISTED),
  ] as TagOption[];
  const pick = Math.min(sel, Math.max(options.length - 1, 0));

  const add = (name: string) => {
    const tag = normalizeTag(name);
    setDraft("");
    setSel(0);
    if (!tag || list.includes(tag)) return;
    change([...list, tag]);
    if (sugg.includes(tag)) changeSuggested(sugg.filter((s) => s !== tag));
  };
  // What is typed right now; Esc empties it first, so the blur that follows doesn't add it.
  const live = useRef("");
  live.current = draft;
  const close = () => { live.current = ""; setOpen(false); setDraft(""); setSel(0); };
  // Clicking away (or Create / Save in a dialog) keeps what was typed.
  const blur = () => {
    const tag = normalizeTag(live.current);
    if (tag) add(tag);
    close();
  };
  // Esc closes the open tag input first, not the panel or dialog around it.
  useLayer(close, { active: open });
  const start = () => setOpen(true);

  return (
    <div className="tag-editor" aria-label="Tags">
      {list.map((g) => (
        <span key={g} className="tag-chip" style={tagStyle(g)}>
          #{g}
          <button type="button" className="tag-x" aria-label={`Remove tag ${g}`} title="Remove" disabled={disabled}
            onClick={() => change(list.filter((x) => x !== g))}><CloseIcon size={12} /></button>
        </span>
      ))}
      {sugg.filter((g) => !list.includes(g)).map((g) => (
        <span key={g} className="tag-chip suggested" style={tagStyle(g)} title="Suggested tag">
          #{g}
          <button type="button" className="tag-x" aria-label={`Keep tag ${g}`} title="Keep" disabled={disabled} onClick={() => add(g)}><CheckIcon size={12} /></button>
          <button type="button" className="tag-x" aria-label={`Drop suggested tag ${g}`} title="Drop" disabled={disabled}
            onClick={() => changeSuggested(sugg.filter((s) => s !== g))}><CloseIcon size={12} /></button>
        </span>
      ))}
      {open ? (
        <span className="tag-input-wrap">
          <input ref={inputRef} autoFocus className="tag-input" value={draft} placeholder="tag name" aria-label="Add a tag" disabled={disabled}
            role="combobox" aria-expanded={options.length > 0} aria-autocomplete="list"
            onChange={(e) => { setDraft(e.target.value); setSel(0); }}
            onBlur={blur}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setSel(Math.min(pick + 1, options.length - 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setSel(Math.max(pick - 1, 0)); }
              else if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                if (options[pick]) add(options[pick].name);
                else if (typed) add(typed);
              // Held down to clear a word, it stops there and takes no tags.
              } else if (e.key === "Backspace" && !e.repeat && !draft && list.length) change(list.slice(0, -1));
            }} />
          {options.length > 0 && (
            <TagMenu label="Tags" options={options} on={pick} onHover={setSel} onPick={(name) => { add(name); inputRef.current?.focus(); }} />
          )}
        </span>
      ) : (
        <button type="button" className="tag-add" disabled={disabled} onClick={start}>+ tag</button>
      )}
    </div>
  );
}
