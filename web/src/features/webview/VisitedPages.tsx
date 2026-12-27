// The pages the user visited: under the address while they type, and in the page's place while none is open.
import { useEffect, useRef, useState } from "react";
import { SearchIcon, WindowIcon } from "../../components/icons";
import { api, type VisitedPage } from "../../lib/api";
import { byDay, marked, pageLines } from "./addressWords";

const WAIT_MS = 120;

export interface Visited { q: string; pages: VisitedPage[] }

/** The pages for `q`; null: don't look. What stood there stays until the next answer comes. */
export function useVisited(q: string | null): { got: Visited | null; ask: (q: string) => Promise<VisitedPage[]> } {
  const [got, setGot] = useState<Visited | null>(null);
  const last = useRef<{ q: string; answer: Promise<VisitedPage[]> } | null>(null);
  const ask = (words: string) => {
    if (last.current?.q === words) return last.current.answer;
    const mine = { q: words, answer: api.browserHistory(words).then((r) => r.pages, () => []) };
    last.current = mine;
    void mine.answer.then((pages) => { if (last.current === mine) setGot({ q: words, pages }); });
    return mine.answer;
  };
  useEffect(() => {
    if (q === null) { last.current = null; setGot(null); return; }
    const t = setTimeout(() => void ask(q), q ? WAIT_MS : 0);
    return () => clearTimeout(t);
  }, [q]);
  return { got, ask };
}

const Marked = ({ text, typed }: { text: string; typed: string }) => <>{marked(text, typed).map((x, i) => (x.hit ? <mark key={i}>{x.text}</mark> : x.text))}</>;

/** `here`: the browser that is open. A page of another one says which. */
export function PageLines({ p, typed = "", here }: { p: VisitedPage; typed?: string; here: string }) {
  const { name, under } = pageLines(p);
  return (
    <>
      <WindowIcon size={16} />
      <span className="wv-page"><b><Marked text={name} typed={typed} /></b>{under && <small><Marked text={under} typed={typed} /></small>}</span>
      {p.browser !== here && <small className="wv-in">in {p.browserName}</small>}
    </>
  );
}

/** Under the address: the pages found, then the search. The keyboard stays in the address, which names the row it is at. */
export function FoundPages({ id, got, typed, search, at, here, onPick, onSearch }: {
  id: string; got: VisitedPage[]; typed: string; search: boolean; at: number; here: string; onPick: (p: VisitedPage) => void; onSearch: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" }); }, [at]);
  const row = (i: number) => ({ id: `${id}-${i}`, role: "option", "aria-selected": at === i, tabIndex: -1, className: "wv-found-row" }) as const;
  return (
    // A press keeps the keyboard in the address: leaving it would close the list before the click.
    <div ref={box} id={id} className="wv-found" role="listbox" aria-label="Pages you visited" onMouseDown={(e) => e.preventDefault()}>
      {got.map((p, i) => <button key={`${p.browser} ${p.url}`} type="button" {...row(i)} onClick={() => onPick(p)}><PageLines p={p} typed={typed} here={here} /></button>)}
      {search && <button type="button" {...row(got.length)} onClick={onSearch}><SearchIcon size={16} /><span className="wv-page"><b>Search Google for “{typed.trim()}”</b></span></button>}
    </div>
  );
}

/** In the page's place: the last pages by day. */
export function LastPages({ here, onPick }: { here: string; onPick: (p: VisitedPage) => void }) {
  const { got } = useVisited("");
  if (!got) return null;
  if (!got.pages.length) return <p className="muted">Type a web address above to open a page. Pages you visit show up here.</p>;
  return (
    <>
      {byDay(got.pages).map((d) => (
        <section key={d.day} className="wv-day" aria-label={d.day}>
          <h4>{d.day}</h4>
          <div>{d.pages.map((p) => <button key={`${p.browser} ${p.url}`} type="button" className="wv-found-row" onClick={() => onPick(p)}><PageLines p={p} here={here} /></button>)}</div>
        </section>
      ))}
    </>
  );
}
