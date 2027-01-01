import { useDeskName } from "../ticket/DeskName";
import { useEffect, useRef, useState } from "react";
import { api, safeHref, subscribe, type ConnectAsk, type McpServer } from "../../lib/api";
import { openSignIn } from "./passConnect";
import { shortName } from "./claudeSignIn";
import { PasteRedirect } from "./PasteRedirect";
import { BoxDone } from "./BoxDone";
import { connectBoxState, reasonSentence } from "./connectBoxState";

/**
 * Claude asked to connect one of its tools (ask_connection): "Connect <service>" and "Skip, carry on without it". The
 * board picks the sign-in: a tool added in Claude Code signs in with the board's own flow (as in Connections, with the
 * paste fallback for a phone). Once connected (or skipped) the box tells the board, which resumes the ticket in a new run.
 */
export function ConnectBox({ slug, ticketId, chatId, onAnswer, uuid, ask, answered, old, onError }: {
  slug: string;
  /** Where the box is: a ticket's chat, or (chatId) a quick chat. One of the two. */
  ticketId?: string;
  chatId?: string;
  /** In a teammate's chat: where the answer goes. */
  onAnswer?: (state: "connected" | "skipped") => Promise<unknown>;
  uuid: string;
  ask: ConnectAsk;
  /** The ticket's (or quick chat's) connectCards entry for this box, once answered (carried: closed by a message the
   *  user wrote meanwhile; the server then refuses a late answer, and the re-check below stops). */
  answered?: { state: "connected" | "skipped" | "carried"; at?: string };
  /** An unanswered box a newer connect box replaced: shown closed. */
  old?: boolean;
  onError: (m: string) => void;
}) {
  const { who, Who } = useDeskName();
  const live = !answered && !old;
  const [servers, setServers] = useState<McpServer[] | null>(null);
  // The user clicked Connect here: this sign-in tells Claude by itself once the tool is connected.
  const [signing, setSigning] = useState(false);
  const [busy, setBusy] = useState<"connect" | "skip" | "cancel" | null>(null);
  // The tab opened on the Connect click, waiting for the sign-in link (opened in the click so it isn't blocked).
  const tab = useRef<{ win: Window | null; seen: boolean } | null>(null);
  const told = useRef(false);
  // The browser blocked the new tab (window.open gave nothing): the box says so instead of "opened in a new tab".
  const [blocked, setBlocked] = useState(false);

  // Claude's tools, live (the same list the Connections window shows), only while the box can still be answered.
  useEffect(() => {
    if (!live) return;
    let on = true;
    api.mcp().then((s) => on && setServers(s.servers), () => on && setServers([]));
    const off = subscribe((e) => {
      if (e.type === "mcp.updated") setServers(e.state.servers);
    });
    return () => { on = false; off(); };
  }, [live]);

  const server = servers?.find((s) => s.name === ask.service) ?? null;
  const claudeAi = server ? server.scope === "claude.ai" : /^claude\.ai\s/.test(ask.service);
  const name = shortName({ name: ask.service, scope: claudeAi ? "claude.ai" : "user" });
  const state = connectBoxState({ answered, old, servers, service: ask.service, signing });
  const reason = reasonSentence(ask.reason);

  const answer = async (kind: "connected" | "skipped") => {
    if (told.current) return;
    told.current = true;
    setBusy(kind === "skipped" ? "skip" : null);
    try {
      await (onAnswer ? onAnswer(kind) : chatId ? api.answerChatConnectCard(slug, chatId, uuid, kind) : api.answerConnectCard(slug, ticketId!, uuid, kind));
    } catch (e: any) {
      told.current = false;
      // Answered already (another tab or device): the ticket's update closes the box.
      if (!/already answered|being answered/.test(e.message ?? "")) onError(e.message);
    } finally {
      setBusy(null);
    }
  };

  // Connected after this box's Connect: tell Claude.
  useEffect(() => {
    if (state === "ready" && signing) void answer("connected");
  }, [state, signing]);

  // Point the waiting tab at the board's sign-in link once it has one; close it if the sign-in ended without one.
  useEffect(() => {
    const t = tab.current;
    if (!t) return;
    const login = server?.login;
    if (login?.state === "waiting" && login.url) {
      tab.current = null;
      try {
        openSignIn(t.win, login.url);
      } catch (e: any) {
        onError(e.message);
      }
    } else if (login?.state === "waiting") t.seen = true;
    else if (t.seen) {
      tab.current = null;
      t.win?.close();
      if (login?.state !== "failed" && server?.status !== "connected") setSigning(false);
    }
  }, [server]);

  if (state === "connected") {
    return <BoxDone ok className="connect-box" verb="Connected" at={answered?.at}>✓ {name} is connected. {Who} is carrying on.</BoxDone>;
  }
  if (state === "skipped") {
    return <BoxDone ok={false} className="connect-box" verb="Skipped" at={answered?.at}>Skipped. {Who} carries on without {name}.</BoxDone>;
  }
  if (state === "carried") {
    return (
      <BoxDone ok={false} className="connect-box" verb="Closed" at={answered?.at}>
        Closed because you wrote in the chat.
      </BoxDone>
    );
  }
  if (state === "old") {
    return <div className="keys-box done connect-box"><span className="muted small">🔌 {Who} asked to connect {name} here; the newer connect box below replaces this one.</span></div>;
  }

  const connect = () => {
    // The sign-in page must not be able to steer the board's tab.
    const win = window.open("about:blank", "_blank");
    if (win) win.opener = null;
    setBlocked(!win);
    tab.current?.win?.close();
    tab.current = { win, seen: false };
    setSigning(true);
    setBusy("connect");
    api.mcpLogin(ask.service).catch((e: any) => {
      win?.close();
      tab.current = null;
      setSigning(false);
      onError(e.message);
    }).finally(() => setBusy(null));
  };

  const cancel = async () => {
    setSigning(false);
    tab.current?.win?.close();
    tab.current = null;
    if (claudeAi || server?.login?.state !== "waiting") return;
    setBusy("cancel");
    try {
      await api.mcpCancelLogin(ask.service);
    } catch (e: any) {
      onError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const skip = <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void answer("skipped")}>{busy === "skip" ? `Telling ${who}…` : "Skip, carry on without it"}</button>;
  const login = server?.login;
  // Existing requests can still be dismissed without claiming the account grants board access.
  if (state === "external") return (
    <div className="keys-box connect-box">
      <div className="keys-title">{name}</div>
      <div className="keys-sub">Access is managed outside the board.</div>
      <div className="keys-actions">{skip}</div>
    </div>
  );
  const again = safeHref(login?.url);

  return (
    <div className="keys-box connect-box" role="group" aria-label={`Connect ${name}`}>
      <div className="keys-title">🔌 Connect {name}</div>
      {state === "signing" ? (
        <>
          <div className="keys-sub" aria-live="polite">
            <span className="spinner" />{" "}
            {login?.url ? blocked
                ? "Your browser blocked the new tab. Open the sign-in page to finish."
                : "A sign-in page opened in a new tab. Finish there and this box updates by itself." : "Starting the sign-in…"}
          </div>
          <div className="keys-actions">
            {again && <a className="btn" href={again} target="_blank" rel="noopener noreferrer" onClick={() => setBlocked(false)}>{blocked ? "Open the sign-in page" : "Open the sign-in page again"}</a>}
            <button type="button" className="btn ghost" disabled={busy === "cancel"} onClick={() => void cancel()}>Cancel</button>
          </div>
          {login?.canPaste && login.url && <PasteRedirect name={ask.service} />}
        </>
      ) : state === "ready" ? (
        <>
          <div className="keys-sub">{reason} {name} is connected now.</div>
          <div className="keys-actions">
            <button type="button" className="btn primary" disabled={!!busy} onClick={() => void answer("connected")}>Carry on</button>
          </div>
        </>
      ) : state === "missing" || state === "cant" ? (
        <>
          <div className="keys-sub">
            {reason}{" "}
            {state === "missing"
              ? `${name} isn't in Connections any more, so it can't be connected from here. Add it in Connections (the ⋯ menu), or skip it.`
              : `${name} doesn't connect with a sign-in. Open Connections (the ⋯ menu) to see what it needs, or skip it.`}
          </div>
          <div className="keys-actions">{skip}</div>
        </>
      ) : (
        <>
          <div className="keys-sub">{reason} You sign in once, and {who} can use it from then on.</div>
          {state === "failed" && (
            <div className="keys-sub connect-note" role="status">The last sign-in didn't finish. Try again, or skip it.</div>
          )}
          <div className="keys-actions">
            <button type="button" className="btn primary" disabled={state === "loading" || !!busy} onClick={connect}>
              {busy === "connect" ? "Starting…" : state === "failed" ? "Try again" : `Connect ${name}`}
            </button>
            {skip}
          </div>
        </>
      )}
    </div>
  );
}
