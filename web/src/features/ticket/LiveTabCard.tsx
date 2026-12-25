// The live picture of the tab the ticket's run works in now in a board browser (mockup g, option 1), at the top of the
// chat: a small picture with the browser's name, the page address and "live · 3 s ago"; a tap opens it over the whole
// window (LiveView.tsx). It asks the board for a new picture every 3 s (5 s on phone), and for a sharp one every 1 s
// (2 s on phone) while it is enlarged, only while the ticket is open, its run is going and the page is on screen;
// nothing is asked when nobody looks. Hidden while the run has no tab in a board browser. The picture is the board's
// (never the AI's) and is never saved.
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { usePhone } from "../../hooks/usePhone";
import { api, type LiveTabShot } from "../../lib/api";
import { LiveView } from "./LiveView";
import { EMPTY_TAB, emptyPage, liveEvery, liveLine, nextAsk, shortAddress } from "./liveTab";

export function LiveTabCard({ slug, ticketId, running }: { slug: string; ticketId: string; running: boolean }) {
  const phone = usePhone();
  const [big, setBig] = useState(false);
  const every = liveEvery(phone, big);
  const { shot, error } = useLiveTab(slug, ticketId, running, every, big);
  // The run ended or its tab closed: the view goes with it, and doesn't come back by itself with the next tab.
  useEffect(() => { if (!shot) setBig(false); }, [shot]);
  const now = useSecond(!!shot);
  if (!shot) return null;
  const line = liveLine(shot.at, now, every);
  const blank = emptyPage(shot.url);
  const name = shot.browser || "Board browser";
  const address = shortAddress(shot.url);
  const alt = `The task's browser tab: ${shot.title || address}`;
  // Safari doesn't focus a clicked button; the view gives the focus back to what has it now.
  const enlarge = (e: MouseEvent<HTMLButtonElement>) => { e.currentTarget.focus({ preventScroll: true }); setBig(true); };
  const status = (
    <span className={`live-tab-when ${line.live ? "on" : ""}`}>
      <span className="live-tab-dot" aria-hidden />{line.text}
    </span>
  );
  return (
    <section className="live-tab" aria-label="The task's browser tab">
      <button type="button" className="live-tab-thumb" onClick={enlarge} aria-label={`Enlarge the picture of the tab in ${name}`}>
        {blank ? <span className="live-tab-empty">{EMPTY_TAB}</span> : <img className="live-tab-img" src={shot.src} alt={alt} />}
      </button>
      <div className="live-tab-info">
        <div className="live-tab-head">
          <span className="live-tab-name">Browser: {name}</span>
          <button type="button" className="btn sm" onClick={enlarge}>Enlarge</button>
        </div>
        <span className="live-tab-url" title={shot.url}>{address}</span>
        <span className="live-tab-meta">{status}{!phone && <span className="muted"> · refreshes every {every} s while this is open</span>}</span>
        {error && <span className="live-tab-error" role="status">No new picture: {error}</span>}
      </div>
      {big && <LiveView name={name} url={shot.url} src={blank ? null : shot.src} alt={alt} status={status} error={error} onClose={() => setBig(false)} />}
    </section>
  );
}

/**
 * Asks for a new picture every `every` seconds while `on` and the page is visible: none while the page is hidden (it
 * asks again at once when it comes back), none after the ticket closes or the run ends. Keeps the last picture when
 * one request fails (with the error); a 204 (no tab now) hides the card. Old pictures' object URLs are freed. `big` asks
 * for the sharp picture; changing it asks at once, after the request that is open, so there are never two.
 */
function useLiveTab(slug: string, id: string, on: boolean, every: number, big: boolean) {
  const [shot, setShot] = useState<LiveTabShot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const last = useRef<string | null>(null);
  const want = useRef({ every, big });
  const again = useRef(() => {});
  useEffect(() => {
    if (want.current.every === every && want.current.big === big) return;
    want.current = { every, big };
    again.current();
  }, [every, big]);
  useEffect(() => {
    const keep = (s: LiveTabShot | null) => {
      if (last.current) URL.revokeObjectURL(last.current);
      last.current = s?.src ?? null;
      setShot(s);
    };
    if (!on) { keep(null); setError(null); return; }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let asking = false;
    const visible = () => document.visibilityState === "visible";
    const later = (ms: number) => { if (!stopped && visible()) timer = setTimeout(ask, ms); };
    async function ask() {
      timer = null;
      if (stopped || asking || !visible()) return;
      asking = true;
      const asked = want.current, began = Date.now();
      try {
        const s = await api.liveTab(slug, id, asked.big);
        if (stopped) { if (s) URL.revokeObjectURL(s.src); return; }
        keep(s);
        setError(null);
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      } finally {
        asking = false;
        later(asked === want.current ? nextAsk(asked.every, Date.now() - began) : 0);
      }
    }
    const askNow = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (visible()) void ask();
    };
    again.current = askNow;
    document.addEventListener("visibilitychange", askNow);
    void ask();
    return () => {
      stopped = true;
      again.current = () => {};
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", askNow);
      keep(null);
    };
  }, [slug, id, on]);
  return { shot, error };
}

/** The time now, once a second while `on` (the "N s ago" count). */
function useSecond(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}
