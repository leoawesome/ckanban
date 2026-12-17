import { Fragment, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { comboAria } from "../../components/SlashPicker";
import { createPortal } from "react-dom";
import { useLayer } from "../../lib/layers";
import { firstLine, listKey, matchSnippets, replaceQuery, snippetQuery } from "./snippetText";
import { useSnippets } from "./snippets";

const GAP = 6;

/**
 * A row listed before the snippets (the ticket chat's guests: other AIs, then teammates). `insert` replaces the typed
 * `@query`; `off` greys the row with its reason and it can't be picked; a new `group` starts with its heading.
 */
export type LeadRow = { key: string; group: string; title: string; sub: string; insert: string; face?: ReactNode; off?: string | null };
export type Lead = {
  /** The rows for the typed query (without the `@`). */
  rows: (query: string) => LeadRow[];
  /** One line at the top (e.g. guests only read on this ticket). */
  note?: string | null;
  /** Still loading: the empty-snippets help waits. */
  loading?: boolean;
  /** Called when an `@` query opens, to load the rows. */
  want?: () => void;
};

/**
 * `@name` autocomplete for a markdown textarea: typing `@` at a word start lists the board's snippets,
 * ↑↓ choose, Enter/Tab replace `@query` with the snippet's full text, Esc closes.
 * Wire `handlers` onto the textarea and call `onKeyDown` first in its own key handler (true = handled).
 */
export function useSnippetPicker({ slug, ref, setValue, lead }: {
  slug: string;
  ref: RefObject<HTMLTextAreaElement | null>;
  setValue: (v: string) => void;
  /** Rows listed before the snippets, under their own headings (the ticket chat's guests). */
  lead?: Lead;
}) {
  const snippets = useSnippets(slug);
  const [q, setQ] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  // Esc closes the popup for this one `@` (it reopens on a new one).
  const dismissed = useRef<number | null>(null);
  const caret = useRef<number | null>(null);

  const matches = q && snippets ? matchSnippets(snippets, q.query) : [];
  const leadRows = q && lead ? lead.rows(q.query) : [];
  const empty = !!q && !!snippets && snippets.length === 0 && q.query === "" && !leadRows.length && !lead?.loading;
  const note = q && lead?.note ? lead.note : null;
  // Guests first, then snippets; a greyed row can't be picked, so the arrows skip it.
  type Item = { kind: "lead"; row: LeadRow } | { kind: "snippet"; s: (typeof matches)[number] };
  const items: Item[] = [...leadRows.map((row) => ({ kind: "lead" as const, row })), ...matches.map((s) => ({ kind: "snippet" as const, s }))];
  const pickable = items.flatMap((it, i) => (it.kind === "lead" && it.row.off ? [] : [i]));
  const on = pickable.includes(active) ? active : pickable[0] ?? -1;
  const open = !!q && (items.length > 0 || empty || (!!note && !!lead?.loading));

  useLayer(() => {
    if (q) dismissed.current = q.start;
    setQ(null);
  }, { active: open });

  useLayoutEffect(() => {
    const el = ref.current;
    if (caret.current === null || !el) return;
    el.focus();
    el.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  const listId = useId();

  const update = () => {
    const el = ref.current;
    if (!el || el.selectionStart !== el.selectionEnd) return setQ(null);
    const next = snippetQuery(el.value, el.selectionStart);
    if (!next || next.start !== dismissed.current) dismissed.current = null;
    if (next && next.start === dismissed.current) return setQ(null);
    if (!next || q?.start !== next.start || q.query !== next.query) setActive(0);
    if (next && !q) lead?.want?.();
    setQ(next);
  };

  const insert = (i: number) => {
    const el = ref.current;
    const it = items[i];
    if (!el || !q || !it || (it.kind === "lead" && it.row.off)) return;
    const r = replaceQuery(el.value, q.start, q.start + 1 + q.query.length, it.kind === "lead" ? it.row.insert : it.s.text);
    caret.current = r.caret;
    setValue(r.value);
    setQ(null);
  };

  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!open || e.nativeEvent.isComposing) return false;
    const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
    const act = plain && (e.key === "Enter" || e.key === "Tab") ? listKey(e.key, items.length, pickable.length) : "pass";
    if (act === "pass" && !pickable.length) return false;
    const go = (d: number) => {
      const at = pickable.indexOf(on);
      setActive(pickable[(at + d + pickable.length) % pickable.length]);
    };
    if (e.key === "ArrowDown") go(1);
    else if (e.key === "ArrowUp") go(-1);
    else if (act === "pick") insert(on);
    else if (act !== "hold") return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  let popup: React.ReactNode = null;
  const el = ref.current;
  if (open && el) {
    const rect = el.getBoundingClientRect();
    // With guest rows on a narrow screen it takes the whole width (faces and reasons need the room).
    const wide = !!lead && window.innerWidth < 720;
    const width = wide ? window.innerWidth - 16 : Math.min(420, window.innerWidth - 16, Math.max(260, rect.width - 24));
    const style: CSSProperties = { left: wide ? 8 : Math.max(8, Math.min(rect.left + 12, window.innerWidth - width - 8)), width };
    // Above the textarea when there's room (chat composer sits at the bottom), else below. Above, it never runs past
    // the top of what is visible (a phone with its keyboard open leaves little room).
    const top = window.visualViewport?.offsetTop ?? 0;
    if (rect.top > 260) {
      style.bottom = window.innerHeight - rect.top + GAP;
      if (leadRows.length) style.maxHeight = Math.max(160, Math.min(400, rect.top - top - GAP - 8));
    } else style.top = rect.bottom + GAP;
    popup = createPortal(
      <div id={listId} className={`snippet-pop${lead ? " guest-pop" : ""}`} role="listbox" aria-label={lead ? "Teammates and snippets" : "Snippets"} style={style} onMouseDown={(e) => e.preventDefault()}>
        {note && <div className="guest-pop-note" role="note">{note}</div>}
        {empty ? (
          <div className="snippet-empty">
            <b>No snippets yet</b>
            <span>Save reusable prompt text under <b>⋯ → Snippets</b>, then type <code>@name</code> here to insert it.</span>
          </div>
        ) : (
          <>
            {items.map((it, i) => {
              const group = it.kind === "lead" ? it.row.group : "Snippets";
              const prev = i > 0 ? items[i - 1] : null;
              const heading = (lead && leadRows.length && (!prev || (prev.kind === "lead" ? prev.row.group : "Snippets") !== group))
                ? <div className="guest-pop-head" role="presentation">{group}</div> : null;
              if (it.kind === "lead") {
                const r = it.row;
                return (
                  <Fragment key={`lead-${r.key}`}>
                    {heading}
                    <div id={`${listId}-${i}`} role="option" aria-selected={i === on} aria-disabled={r.off ? true : undefined}
                      className={`snippet-item guest-item${i === on ? " on" : ""}${r.off ? " off" : ""}`}
                      onMouseEnter={() => { if (!r.off) setActive(i); }} onClick={() => insert(i)}>
                      {r.face}
                      <span className="guest-item-text"><b>{r.title}</b><span>{r.sub}</span></span>
                    </div>
                  </Fragment>
                );
              }
              const s = it.s;
              return (
                <Fragment key={s.id}>
                  {heading}
                  <div id={`${listId}-${i}`} role="option" aria-selected={i === on} className={`snippet-item${i === on ? " on" : ""}`}
                    onMouseEnter={() => setActive(i)} onClick={() => insert(i)}>
                    <b>@{s.name}{s.scope !== "global" && <span className="snippet-scope">this board</span>}</b>
                    <span>{firstLine(s.text)}</span>
                  </div>
                </Fragment>
              );
            })}
            {lead?.loading && !leadRows.length && <div className="guest-pop-note muted">Loading who can join…</div>}
            <div className="snippet-foot"><kbd>↑</kbd><kbd>↓</kbd> choose · <kbd>Enter</kbd> {lead ? "pick" : "insert text"} · <kbd>Esc</kbd> close</div>
          </>
        )}
      </div>,
      document.body,
    );
  }

  return {
    popup,
    onKeyDown,
    /** Spread on the textarea; re-checks the `@query` whenever the text or caret moves. */
    handlers: { onSelect: update, onBlur: () => setQ(null) },
    /** While the list is open, spread on the textarea (see SlashPicker's comboAria; null: closed). */
    aria: open && el ? comboAria(listId, on >= 0 ? `${listId}-${on}` : undefined) : null,
  };
}
