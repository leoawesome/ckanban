import { useEffect, useId, useState, type FormEvent } from "react";
import { api, copy, type RemoteAgent, type RemoteAgentLog, type RemoteAgentsState } from "../../lib/api";
import { toast } from "../../components/toast";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { fullTime } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { machine } from "../../lib/host";
import { addressText, agentMeta, logTime, revokedText, stoppedText, toolText, usedText } from "./remoteAgentsText";

type Added = { name: string; key: string; address: string };
type LogView = { id: string; entries: RemoteAgentLog["entries"]; next: RemoteAgentLog["next"]; loading: boolean; error: string | null };

/**
 * Phone access → Your web address → Remote agents: AI agents on other computers (like Grok) that use the board through
 * the web address with their own key. Add one (its key is shown once), see what each did, revoke it. A revoked agent
 * stays in the list, greyed, so its log can still be read.
 * Lists are small (a handful of agents); the log is paged by the server.
 */
export function RemoteAgents({ cfOn, onOpenTicket, onPrivate }: { onPrivate: (dirty: boolean) => void; cfOn: boolean; onOpenTicket?: (board: string, id: string) => void }) {
  const [state, setState] = useState<RemoteAgentsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<Added | null>(null);
  const [revoking, setRevoking] = useState<RemoteAgent | null>(null);
  const [log, setLog] = useState<LogView | null>(null);
  const ids = useId();
  useNow();

  // Only report whether leaving would lose the name or one-time key.
  const privateWork = !!name || !!added;
  useEffect(() => {
    onPrivate(privateWork);
    return () => onPrivate(false);
  }, [privateWork, onPrivate]);

  // Read again when Cloudflare is turned on or off above.
  useEffect(() => {
    let live = true;
    setError(null);
    api.remoteAgents().then((s) => live && setState(s)).catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
  }, [cfOn]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) { setNameErr("Type a name, like Grok."); return; }
    setBusy(true);
    setNameErr(null);
    try {
      const { agent, key } = await api.addRemoteAgent(n);
      setState((s) => s && { ...s, agents: [...s.agents.filter((a) => a.id !== agent.id), agent] });
      // Adding the first agent opens the address on Cloudflare: read whether it worked.
      api.remoteAgents().then(setState).catch(() => {});
      setAdded({ name: agent.name, key, address: state?.address ?? "" });
      setAdding(false);
      setName("");
    } catch (err) {
      setNameErr((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (a: RemoteAgent) => {
    const { stopped, queued } = await api.revokeRemoteAgent(a.id);
    const at = new Date().toISOString();
    setState((s) => s && { ...s, agents: s.agents.map((x) => (x.id === a.id ? { ...x, revokedAt: at } : x)) });
    setRevoking(null);
    api.remoteAgents().then(setState).catch(() => {});
    toast(`${a.name} can't use the board any more.`, { tone: "ok" });
    // Its own toast: a phone shows two lines of a toast, and the two sentences together run past them.
    const ended = stoppedText(stopped, queued);
    if (ended) toast(ended, { tone: "ok" });
  };

  const loadLog = async (id: string, before?: RemoteAgentLog["next"]) => {
    setLog((l) => ({ id, entries: l?.id === id && before != null ? l.entries : [], next: l?.id === id ? l.next : null, loading: true, error: null }));
    try {
      const page = await api.remoteAgentLog(id, before);
      setLog((l) => l && l.id === id ? { ...l, entries: [...l.entries, ...page.entries], next: page.next, loading: false } : l);
    } catch (e) {
      setLog((l) => l && l.id === id ? { ...l, loading: false, error: (e as Error).message } : l);
    }
  };
  const toggleLog = (id: string) => (log?.id === id ? setLog(null) : loadLog(id));

  const copyIt = (text: string, what: string) => copy(text).then(() => toast(`${what} copied`, { tone: "ok" }));
  const host = state?.address ? state.address.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : null;

  return (
    <section className="ra" aria-labelledby={`${ids}-h`}>
      <h3 className="ra-title" id={`${ids}-h`}>Remote agents</h3>
      {!state && !error && <div className="muted small"><span className="spinner" /> Checking…</div>}
      {error && !state && <div className="form-error" role="alert">{error}</div>}
      {state && !state.enabled && (
        <p className="muted small">Turn on your web address above first. Agents on other computers reach the board through it.</p>
      )}
      {state?.enabled && (
        <>
          <p className="muted small">Let AI agents on other computers (like Grok) use your board through {host ?? "your web address"}.</p>
          {addressText(state) && <p className="form-error" role="status">{addressText(state)}</p>}
          <div className="ra-warn">
            An agent with a key can start tickets that your teammates work on, on this {machine()} with full permissions. Revoke a key if you stop using it.
          </div>

          {added && (
            <div className="ra-added" role="status">
              <div><b>{added.name} added.</b> Copy the key now; it won't be shown again.</div>
              <div className="ra-copy">
                <span className="ra-label" id={`${ids}-addr`}>Address</span>
                <div className="pa-row">
                  <code className="ra-val" aria-labelledby={`${ids}-addr`}>{added.address}</code>
                  <button className="btn" onClick={() => copyIt(added.address, "Address")} aria-label="Copy the address">Copy</button>
                </div>
              </div>
              <div className="ra-copy">
                <span className="ra-label" id={`${ids}-key`}>Key (send as Authorization: Bearer …)</span>
                <div className="pa-row">
                  <code className="ra-val" aria-labelledby={`${ids}-key`}>{added.key}</code>
                  <button className="btn" onClick={() => copyIt(added.key, "Key")} aria-label="Copy the key">Copy</button>
                </div>
              </div>
              <button className="btn ghost small ra-done" onClick={() => setAdded(null)}>Done, hide the key</button>
            </div>
          )}

          <div className="ra-head">
            <b>Keys</b>
            {!adding && <button className="btn primary" onClick={() => { setAdding(true); setNameErr(null); }}>Add agent</button>}
          </div>

          {adding && (
            <form className="ra-form" onSubmit={add}>
              <label className="pa-field">
                <span>Agent name</span>
                <input type="text" autoFocus autoComplete="off" maxLength={60} value={name} placeholder="Grok"
                  onChange={(e) => setName(e.target.value)} disabled={busy}
                  aria-invalid={!!nameErr} aria-describedby={nameErr ? `${ids}-name-err` : `${ids}-name-help`} />
                {nameErr
                  ? <span className="pa-field-err" id={`${ids}-name-err`}>{nameErr}</span>
                  : <span className="pa-help" id={`${ids}-name-help`}>So you can tell its key apart from others, like the computer or app it runs on.</span>}
              </label>
              <div className="pa-row ra-form-acts">
                <button type="button" className="btn" disabled={busy} onClick={() => { setAdding(false); setName(""); setNameErr(null); }}>Cancel</button>
                <button type="submit" className="btn primary" disabled={busy}>{busy ? "Adding…" : "Add"}</button>
              </div>
            </form>
          )}

          {state.agents.length === 0 && !adding && <p className="muted small">No agents yet.</p>}
          {state.agents.length > 0 && (
            <ul className="ra-list">
              {state.agents.map((a) => {
                const open = log?.id === a.id;
                return (
                  <li key={a.id} className={a.revokedAt ? "ra-row ra-revoked" : "ra-row"}>
                    <div className="ra-main">
                      <div className="ra-info">
                        <div className="ra-name">
                          <span>{a.name}</span>
                          {a.revokedAt
                            ? <span className="pill ra-gone" title={fullTime(a.revokedAt)}>{revokedText(a.revokedAt)}</span>
                            : a.lastUsedAt && <span className="pill ra-used" title={fullTime(a.lastUsedAt)}>{usedText(a.lastUsedAt)}</span>}
                        </div>
                        <div className="ra-meta">
                          {agentMeta(a)}
                          {a.actions > 0 && (
                            <> · <button className="link-btn ra-log-btn" aria-expanded={open} aria-controls={`${ids}-log-${a.id}`} onClick={() => toggleLog(a.id)}>
                              {open ? "Hide log" : "See log"}
                            </button></>
                          )}
                        </div>
                      </div>
                      {!a.revokedAt && <button className="btn ghost danger" onClick={() => setRevoking(a)}>Revoke</button>}
                    </div>
                    {open && log && (
                      <div className="ra-log" id={`${ids}-log-${a.id}`}>
                        {log.entries.length === 0 && log.loading && <div className="muted small"><span className="spinner" /> Loading…</div>}
                        {log.entries.length === 0 && !log.loading && !log.error && <div className="muted small">Nothing yet.</div>}
                        {log.entries.length > 0 && (
                          <ol className="ra-log-list">
                            {log.entries.map((e, i) => (
                              <li key={`${e.at}-${i}`}>
                                <span className="ra-log-tool">{toolText(e.tool)}{e.cutOff && <span className="muted"> (cut off by the revoke)</span>}</span>
                                {e.ticket && (onOpenTicket && e.profile
                                  ? <button className="link-btn ra-log-ticket" onClick={() => onOpenTicket(e.profile!, e.ticket!)}>{e.ticket}</button>
                                  : <span className="ra-log-ticket">{e.ticket}</span>)}
                                <time className="ra-log-time" dateTime={e.at} title={fullTime(e.at)}>{logTime(e.at)}</time>
                              </li>
                            ))}
                          </ol>
                        )}
                        {log.error && <div className="form-error" role="alert">{log.error}</div>}
                        {log.next != null && (
                          <button className="btn small ra-older" disabled={log.loading} onClick={() => loadLog(a.id, log.next)}>
                            {log.loading ? "Loading…" : "Show older"}
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {revoking && (
        <ConfirmDialog title={`Revoke ${revoking.name}'s key?`} confirmLabel="Revoke" busyLabel="Revoking…"
          onConfirm={() => revoke(revoking)} onCancel={() => setRevoking(null)}>
          <p>{revoking.name} can't use the board any more, from this moment. Revoking also stops any work it started. Its log stays here. To let it back in, add it again and give it the new key.</p>
        </ConfirmDialog>
      )}
    </section>
  );
}
