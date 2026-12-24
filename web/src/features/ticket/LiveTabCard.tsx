// The live picture of the tab the ticket's run works in now in a board browser (mockup g, option 1), at the top of the
// chat: a small picture with the browser's name, the page address and "live · 3 s ago"; a tap enlarges it (a bottom
// sheet on phone, a dialog on desktop). It asks the board for a new picture every 3 s (5 s on phone) only while the
// ticket is open, its run is going and the page is on screen; nothing is asked when nobody looks. Hidden while the run
// has no tab in a board browser. The picture is the board's (never the AI's) and is never saved.
import { useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { ZoomSlider, ZoomStage, useZoom } from "../../components/ZoomPicture";
import { usePhone } from "../../hooks/usePhone";
import { api, type LiveTabShot } from "../../lib/api";
import { emptyPage, liveEvery, liveLine, shortAddress } from "./liveTab";

export function LiveTabCard({ slug, ticketId, running }: { slug: string; ticketId: string; running: boolean }) {
  const phone = usePhone();
  const every = liveEvery(phone);
  const { shot, error } = useLiveTab(slug, ticketId, running, every);
  const [big, setBig] = useState(false);
  const now = useSecond(!!shot);
  if (!shot) return null;
  const line = liveLine(shot.at, now, every);
  const blank = emptyPage(shot.url);
  const name = shot.browser || "Board browser";
  const address = shortAddress(shot.url);
  const picture = (cls: string) => blank
    ? <span className={`${cls} live-tab-empty`}>The task's tab is empty right now.</span>
    : <img className={cls} src={shot.src} alt={`The task's browser tab: ${shot.title || address}`} />;
  const status = (
    <span className={`live-tab-when ${line.live ? "on" : ""}`}>
      <span className="live-tab-dot" aria-hidden />{line.text}
    </span>
  );
  return (
    <section className="live-tab" aria-label="The task's browser tab">
      <button type="button" className="live-tab-thumb" onClick={() => setBig(true)} aria-label={`Enlarge the picture of the tab in ${name}`}>
        {picture("live-tab-img")}
      </button>
      <div className="live-tab-info">
        <div className="live-tab-head">
          <span className="live-tab-name">Browser: {name}</span>
          <button type="button" className="btn sm" onClick={() => setBig(true)}>Enlarge</button>
        </div>
        <span className="live-tab-url" title={shot.url}>{address}</span>
        <span className="live-tab-meta">{status}{!phone && <span className="muted"> · refreshes every {every} s while this is open</span>}</span>
        {error && <span className="live-tab-error" role="status">No new picture: {error}</span>}
      </div>
      {big && (
        <Modal title={`Browser: ${name}`} subtitle={<span className="live-tab-url" title={shot.url}>{address}</span>} onClose={() => setBig(false)} wide className="live-tab-modal">
          <div className="live-tab-body">
            {blank ? <div className="live-tab-stage">{picture("live-tab-full")}</div>
              : <LiveZoom src={shot.src} alt={`The task's browser tab: ${shot.title || address}`} />}
            <div className="live-tab-foot">{status}<span className="muted">Refreshes every {every} s while this is open</span></div>
          </div>
        </Modal>
      )}
    </section>
  );
}

// Its own part, so the zoom starts whole each time the picture is opened.
function LiveZoom({ src, alt }: { src: string; alt: string }) {
  const zoomer = useZoom();
  return (
    <>
      <ZoomStage zoomer={zoomer} src={src} alt={alt} label="Browser picture" className="live-tab-stage" imgClass="live-tab-full" />
      <ZoomSlider zoomer={zoomer} />
    </>
  );
}

/**
 * Asks for a new picture every `every` seconds while `on` and the page is visible: none while the page is hidden (it
 * asks again at once when it comes back), none after the ticket closes or the run ends. Keeps the last picture when
 * one request fails (with the error); a 204 (no tab now) hides the card. Old pictures' object URLs are freed.
 */
function useLiveTab(slug: string, id: string, on: boolean, every: number) {
  const [shot, setShot] = useState<LiveTabShot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const last = useRef<string | null>(null);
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
    const later = () => { if (!stopped && visible()) timer = setTimeout(ask, every * 1000); };
    async function ask() {
      timer = null;
      if (stopped || asking || !visible()) return;
      asking = true;
      try {
        const s = await api.liveTab(slug, id);
        if (stopped) { if (s) URL.revokeObjectURL(s.src); return; }
        keep(s);
        setError(null);
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      } finally {
        asking = false;
        later();
      }
    }
    const onVisible = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (visible()) void ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    void ask();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      keep(null);
    };
  }, [slug, id, on, every]);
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
