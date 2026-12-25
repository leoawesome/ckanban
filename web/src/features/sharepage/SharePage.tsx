import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onReconnect, subscribe, type ShareMe } from "../../lib/api";
import { endShareEvents, reopenShareEvents } from "../../lib/shareMode";
import { toast, Toaster } from "../../components/toast";
import { shareClient } from "./api";
import { DoorCard, EndedScreen, JoinScreen, LoadingScreen, WaitingScreen } from "./DoorScreens";
import { laterPart } from "./later";
import { asSentence } from "../share/shareText";
import { endedText, secretOf } from "./pageText";

// Someone who isn't in yet loads only the door.
const NotLoaded = () => <DoorCard title="The ticket didn't load" live><p>Check your connection, then try again.</p><button type="button" className="btn primary" onClick={() => location.reload()}>Try again</button></DoorCard>;
const TicketPage = lazy(() => laterPart(() => import("./TicketPage").then((m) => ({ default: m.TicketPage })), NotLoaded));
const RETRY_MS = 5_000;

/** The secret, out of the address and in memory only: never in storage, a log or the browser's history once they are in. */
const clearAddress = () => { if (location.hash) history.replaceState(history.state, "", location.pathname); };

type View =
  | { at: "loading" }
  | { at: "away" }
  | { at: "join"; owner: string; again?: boolean; name?: string }
  | { at: "waiting"; me: ShareMe; renaming?: boolean }
  | { at: "in"; me: ShareMe }
  | { at: "tries"; error: string }
  | { at: "ended"; me: ShareMe | null; noSecret?: boolean };

export function SharePage({ sid }: { sid: string }) {
  const api = useMemo(() => shareClient(sid), [sid]);
  const secret = useRef(secretOf(location.hash));
  const [view, setView] = useState<View>({ at: "loading" });
  const owner = useRef<string | null>(null);
  const wasWaiting = useRef(false);

  const take = useCallback((me: ShareMe) => {
    if (me.owner?.name) owner.current = me.owner.name;
    if (me.state === "in") {
      clearAddress();
      if (wasWaiting.current) toast(`${owner.current ?? "They"} let you in`, { tone: "ok" });
      wasWaiting.current = false;
      setView((v) => ({ at: "in", me: v.at === "in" ? { ...v.me, ...me } : me }));
    } else if (me.state === "waiting") {
      wasWaiting.current = true;
      setView((v) => ({ at: "waiting", me, renaming: v.at === "waiting" && v.renaming }));
    } else if (me.state === "declined") {
      wasWaiting.current = false;
      setView({ at: "join", owner: owner.current ?? "They", again: true, name: me.me?.name });
    } else if (me.state === "ended") {
      clearAddress();
      endShareEvents();
      setView({ at: "ended", me });
    }
  }, []);

  const start = useCallback(async () => {
    const status = (e: unknown) => (e as { status?: number }).status;
    try {
      const me = await api.me();
      if (me.owner?.name) owner.current = me.owner.name;
      if (me.state === "in" || me.state === "waiting") return take(me);
      if (!secret.current) return me.state === "ended" || me.state === "declined" ? take(me) : setView({ at: "ended", me: null, noSecret: true });
      try {
        const o = await api.open(secret.current);
        owner.current = o.owner;
        setView({ at: "join", owner: o.owner, again: me.state === "declined", name: me.me?.name });
      } catch (e) {
        if (status(e) === 410 || status(e) === 404) me.state === "ended" ? take(me) : setView({ at: "ended", me: null });
        else if (status(e) === 429) setView({ at: "tries", error: asSentence((e as Error).message) });
        else throw e;
      }
    } catch (e) {
      // After the last share the address answers "not found" to everything.
      if (status(e) === 404 || status(e) === 410) return setView({ at: "ended", me: null });
      setView((v) => (v.at === "loading" || v.at === "away" ? { at: "away" } : v));
    }
  }, [api, take]);
  useEffect(() => { void start(); }, [start]);
  useEffect(() => {
    if (view.at !== "away") return;
    const t = setInterval(() => { if (document.visibilityState === "visible") void start(); }, RETRY_MS);
    return () => clearInterval(t);
  }, [view.at, start]);

  // The event stream only while someone waits or is in.
  const live = view.at === "waiting" || view.at === "in";
  useEffect(() => {
    if (!live) return;
    const off = [
      subscribe((e) => {
        if (e.type === "share.me") take(e);
        else if (e.type === "share.ended") take({ state: "ended", why: e.why });
        else if (e.type === "share.people") {
          owner.current = e.owner.name;
          setView((v) => (v.at === "in" ? { ...v, me: { ...v.me, owner: e.owner } } : v));
        }
      }),
      onReconnect(() => void start()),
    ];
    return () => off.forEach((f) => f());
  }, [live, take, start]);
  useEffect(() => { if (view.at !== "in") document.title = "ckanban"; }, [view.at]);

  const join = async (name: string) => {
    const me = await api.join(secret.current ?? "", name);
    // The pass is new: a stream opened with an older one belongs to someone else.
    reopenShareEvents();
    take(me);
  };
  // Without the link's secret (this tab lost it) a waiting name changes at its own address.
  const rename = async (name: string) => { take(await api.rename(name)); setView((v) => (v.at === "waiting" ? { ...v, renaming: false } : v)); };
  const joinFailed = (e: unknown) => {
    if ((e as { status?: number }).status !== 410) return false;
    setView({ at: "ended", me: null });
    return true;
  };

  return (
    <>
      {view.at === "loading" ? <LoadingScreen />
        : view.at === "away" ? <DoorCard title="This page can't be reached right now" live><p>The computer that shares this ticket is asleep or offline. Keep this page open: it tries again by itself.</p></DoorCard>
        : view.at === "tries" ? <DoorCard title="Too many tries" live><p>{view.error || "Wait a few minutes, then open the link again."}</p><button type="button" className="btn primary" onClick={() => void start()}>Try again</button></DoorCard>
        : view.at === "join" ? <JoinScreen key={String(!!view.again)} owner={view.owner} again={view.again} name={view.name} onJoin={join} onFail={joinFailed} />
        : view.at === "waiting" ? (view.renaming
          ? <JoinScreen owner={owner.current ?? "They"} name={view.me.me?.name} onJoin={rename} onFail={joinFailed} onCancel={() => setView({ ...view, renaming: false })} />
          : <WaitingScreen owner={owner.current ?? "They"} name={view.me.me?.name ?? ""} onRename={() => setView({ ...view, renaming: true })} />)
        : view.at === "ended" ? (view.noSecret
          ? <EndedScreen title="Open the whole link" text="Part of this link is missing. Open the link you got again, or ask for a new one." />
          : <EndedScreen {...endedText(view.me?.why, view.me ? owner.current : null)} />)
        : <Suspense fallback={<LoadingScreen />}><TicketPage sid={sid} api={api} me={view.me} onMe={take} /></Suspense>}
      <Toaster />
    </>
  );
}
