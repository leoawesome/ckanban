import { useCallback, useEffect, useMemo, useState } from "react";
import { PlusIcon, WindowIcon } from "../../components/icons";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { api, subscribe, type Ticket, type WebPagesState } from "../../lib/api";
import { openBrowsers } from "../browsers/BrowserChoice";
import { useComments } from "../files/commentStore";
import { useDeskName } from "../ticket/DeskName";
import { unsentLabel } from "../files/mockParts";
import { dropUnused } from "./pictures";
import { webComments, webKey } from "./webMessage";
import { cleanUrl, shortUrl } from "./webTalk";
import { WebWindow } from "./WebWindow";

/** In Outputs: the web pages the ticket's agent had open, each with Open, and the way to any other page. */
export function WebPages({ slug, ticket, onChat }: { slug: string; ticket: Ticket; onChat: () => void }) {
  const { who } = useDeskName();
  const [state, setState] = useState<WebPagesState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ url: string | null; browser?: string } | null>(null);
  const running = !!ticket.running;

  const load = useCallback(() => {
    api.webPages(slug, ticket.id).then((s) => { setState(s); setError(null); }, (e: Error & { status?: number }) => {
      // A board from before this knew web pages: nothing to show until it restarted.
      if (e.status === 404) setState(null);
      setError(e.status === 404 ? null : e.message);
    });
  }, [slug, ticket.id]);
  const again = useLoadAgain(error, load);
  // At each start and end of a run, and when a browser was set up or taken away.
  useEffect(load, [load, running]);
  useEffect(() => subscribe((e) => { if (e.type === "browsers.updated") load(); }), [load]);
  useEffect(() => { void dropUnused(); }, []);

  const saved = useComments(webKey(slug, ticket.id));
  const unsent = useMemo(() => {
    const by = new Map<string, number>();
    for (const c of webComments(saved)) by.set(c.url, (by.get(c.url) ?? 0) + 1);
    return by;
  }, [saved]);

  if (!state) return error ? <section className="output-links wv-pages" aria-label="Web pages"><p className="muted small">Couldn't load the web pages: {error} <button type="button" className="link-btn" onClick={again}>Retry</button></p></section> : null;
  if (state.state === "none") return null;
  if (state.state === "setup") {
    return (
      <section className="output-links wv-pages" aria-label="Web pages">
        <div className="link-row">
          <span className="link-icon" aria-hidden><WindowIcon size={16} /></span>
          <span className="link-text">
            <span className="link-label">Look at web pages here</span>
            <span className="muted small">Needs a browser of the board first</span>
          </span>
          <button type="button" className="btn small" onClick={openBrowsers}>Set up</button>
        </div>
      </section>
    );
  }
  const pages = state.pages.filter((p) => cleanUrl(p.url));
  const known = new Set(pages.map((p) => cleanUrl(p.url)));
  const rows = [
    ...pages.map((p) => ({ url: p.url, name: p.name || shortUrl(p.url), browser: p.browser, about: `Web page ${who} ${p.live ? "has" : "had"} open`, unsent: unsent.get(cleanUrl(p.url)!) ?? 0 })),
    // Comments on another page must be found again too.
    ...[...unsent].filter(([url]) => !known.has(url)).map(([url, n]) => ({ url, name: shortUrl(url), browser: undefined, about: "Web page you commented on", unsent: n })),
  ];
  return (
    <section className="output-links wv-pages" aria-label="Web pages">
      {rows.map((r) => (
        <div key={r.url} className="link-row">
          <span className="link-icon" aria-hidden><WindowIcon size={16} /></span>
          <span className="link-text">
            <span className="link-label" title={r.url}>{r.name}</span>
            <span className="muted small">{r.unsent ? unsentLabel(r.unsent) : r.about}</span>
          </span>
          <button type="button" className="btn small" aria-label={`Open ${r.name}`} onClick={() => setOpen({ url: r.url, browser: r.browser })}>Open</button>
        </div>
      ))}
      <button type="button" className="wv-other" onClick={() => setOpen({ url: null, browser: state.browser?.id })}><PlusIcon size={14} />Open another web page</button>
      {open && <WebWindow slug={slug} ticketId={ticket.id} url={open.url} browser={open.browser} pages={pages} onClose={() => { setOpen(null); load(); }} onChat={() => { setOpen(null); onChat(); }} />}
    </section>
  );
}
