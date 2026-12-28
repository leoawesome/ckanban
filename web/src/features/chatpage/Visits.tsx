// A teammate's visits to other boards: a line for each one on its way, under the reply that sent it, and after the answer
// what didn't work and where it was. "Visit" is the word on the screen; the server calls it a trip.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { api, type PageVisit, type VisitDone } from "../../lib/api";
import { machine } from "../../lib/host";
import { elapsed, sentTime } from "../../lib/time";
import { plainActivity } from "../chat/chatTurns";
import { heldFor } from "../helper/Needs";
import { signInStage } from "../browsers/signInWords";
import { signInInApp } from "../webview/AppBrowser";

export interface VisitUse {
  bot: string;
  /** The teammate's name. */
  label: string;
  /** Those without an answer yet. */
  live: PageVisit[];
  /** Read the chat again after a press. */
  onPressed: () => void;
}
type Seen = { board: string; name: string; chat: string };
export const visitKey = (v: Pick<Seen, "board" | "chat">) => `${v.board}/${v.chat}`;

/** The state, what goes on, and more about it; what can be done stands at the end (on a phone under it). */
function Row({ tone, state, title, more, say, children }: { tone: string; state: string; title: string; more?: ReactNode; say?: boolean; children?: ReactNode }) {
  return (
    <li className="tk visit">
      <div className="visit-words" role={say ? "status" : undefined}>
        <span className={`tk-state ${tone}`}><i aria-hidden />{state}</span>
        <span className="tk-title">{title}</span>
        {more && <span className="visit-more">{more}</span>}
      </div>
      {children && <div className="visit-acts">{children}</div>}
    </li>
  );
}

function usePress(onPressed: () => void) {
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const press = async (run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await run();
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    }
    onPressed();
    if (here.current) setBusy(false);
  };
  return { busy, press };
}

function SignIn({ v, label, busy, press, stop }: { v: PageVisit; label: string; busy: boolean; press: (run: () => Promise<unknown>) => Promise<void>; stop: ReactNode }) {
  const p = v.signInPause!;
  const phone = usePhone();
  const stage = signInStage(p);
  const on = `${label} goes on by itself after that.`;
  const more = stage === "queued" ? `The sign-in opens when the browser is free. Open it now, and the work in that browser waits. ${on}`
    : stage === "open" || stage === "closing" ? `The sign-in is open ${p.windowInApp ? "here in the app" : `on your ${machine()}`}. ${label} goes on when you close it.`
    : `In the ${p.browserName} browser. ${on}`;
  return (
    <Row say tone="asks" state={`Needs you · ${v.name}`} title={stage === "again" ? `${p.siteName} is still signed out` : `Sign in to ${p.siteName}`} more={more}>
      {stage === "queued" ? <>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void press(() => api.openBoardBrowserWindowNow(p.browser))}>{busy ? "Opening…" : "Open it now"}</button>
          <button type="button" className="btn" disabled={busy} onClick={() => void press(() => api.cancelBoardBrowserWindow(p.browser))}>Cancel</button>
        </>
        : stage === "open" || stage === "closing" ? <>
          <button type="button" className="btn primary" disabled={busy || stage === "closing"} onClick={() => void press(() => api.signInPauseDone(p.browser, v.board, v.chat))}>{stage === "closing" ? "Going on…" : "I'm signed in"}</button>
          {p.windowInApp && stage === "open" && <button type="button" className="btn" onClick={() => signInInApp({ ...p, inApp: true })}>Show the sign-in</button>}
        </> : <button type="button" className="btn primary" disabled={busy} onClick={() => { if (!signInInApp(p)) void press(() => api.signInPauseOpen(p.browser, v.board, v.chat)); }}>
          {busy ? "Opening…" : stage === "again" ? "Try again" : phone && !p.inApp ? `Sign in on the ${machine()}` : "Sign in"}
        </button>}
      {stop}
    </Row>
  );
}

function LiveRow({ v, use }: { v: PageVisit; use: VisitUse }) {
  const { busy, press } = usePress(use.onPressed);
  useNow(v.state === "away" ? "second" : false);
  if (v.state === "back") return <Row tone="done" state={`Back from ${v.name}`} title="Has its answer" more={v.ended && elapsed(v.since, Date.parse(v.ended))} />;
  if (v.state === "failed") return <Failed v={v} at={v.ended} use={use} />;
  const stop = <button type="button" className="btn ghost" disabled={busy} aria-label={`Stop: ${v.name}`} onClick={() => void press(() => api.stopVisit(use.bot, v.board, v.chat))}>Stop</button>;
  if (v.signInPause) return <SignIn v={v} label={use.label} busy={busy} press={press} stop={stop} />;
  const by = v.waits?.by;
  const [title, more] = v.waits ? ["Waiting for the browser", by ? `Used by ${by.title ? `“${by.title}”` : "another task"}${by.since ? ` · ${heldFor(by.since)}` : ""}` : elapsed(v.since)]
    : v.until ? ["Waiting for the usage limit to end", `Goes on by itself at ${sentTime(v.until).text}`]
    : [!v.activity || v.activity === "Starting…" ? "On its way" : plainActivity(v.activity) ?? "Thinking", elapsed(v.since)];
  return <Row tone="working" state={`At ${v.name}`} title={title} more={more}>{stop}</Row>;
}

function Failed({ v, at, use }: { v: Seen & { why?: string | null }; at?: string | null; use?: VisitUse }) {
  const { busy, press } = usePress(use?.onPressed ?? (() => {}));
  return (
    <Row tone="failed" state={`Didn't work · ${v.name}`} title={v.why || "It ended without an answer"} more={at && sentTime(at).text}>
      {use && <button type="button" className="btn" disabled={busy} aria-label={`Try again: ${v.name}`} onClick={() => void press(() => api.visitAgain(use.bot, v.board, v.chat))}>Try again</button>}
    </Row>
  );
}

export function VisitRows({ list, use }: { list: PageVisit[]; use: VisitUse }) {
  return <ul className="tks">{list.map((v) => <LiveRow key={visitKey(v)} v={v} use={use} />)}</ul>;
}

/** Under an answer. `newest`: whether no later answer names this visit; only there it can be tried again. */
export function VisitsDone({ list, at, use, newest, again, onOpen }: {
  list: VisitDone[]; at: string; use?: VisitUse;
  /** Whether this one on its way is a failed one of this answer, tried again. */
  again: (v: PageVisit) => boolean; newest: (key: string) => boolean; onOpen: (v: VisitDone) => void;
}) {
  const failed = list.filter((v) => v.state === "failed");
  const seen = list.filter((v) => v.state !== "failed");
  return (
    <>
      {failed.length > 0 && <ul className="tks">{failed.map((v) => {
        const mine = use && newest(visitKey(v)) ? use : undefined;
        const live = mine?.live.find((l) => visitKey(l) === visitKey(v) && again(l));
        return live ? <LiveRow key={visitKey(v)} v={live} use={use!} /> : <Failed key={visitKey(v)} v={v} at={at} use={mine} />;
      })}</ul>}
      {seen.length > 0 && (
        <div className="visited">
          Visited {seen.map((v, i) => (
            <span key={visitKey(v)}>{i ? (i === seen.length - 1 ? " and " : ", ") : ""}<button type="button" title={`What was done at ${v.name}`} onClick={() => onOpen(v)}>{v.name}</button></span>
          ))}
        </div>
      )}
    </>
  );
}
