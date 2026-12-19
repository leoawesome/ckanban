import { useEffect, useId, useRef, useState } from "react";
import { api, copy, type CfState, type RemoteState } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { tabKeys } from "../../lib/tabKeys";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { CloudflareAccess, useCloudflareAccess } from "./CloudflareAccess";
import { RemoteAgents } from "./RemoteAgents";
import { machine } from "../../lib/host";

const TABS = ["tailscale", "cloudflare"] as const;
type Tab = (typeof TABS)[number];

/**
 * Header menu → Phone access, two tabs: Tailscale (the tailnet link, its QR code and the on/off switch, same as
 * `ckanban remote`) and Your web address (Cloudflare with an email login, same as `ckanban remote cloudflare`).
 */
export function PhoneAccessDialog({ onClose, onOpenTicket }: { onClose: () => void; onOpenTicket?: (board: string, id: string) => void }) {
  const [state, setState] = useState<RemoteState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [cf, setCf] = useState<CfState | null>(null);
  const [cfError, setCfError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("tailscale");
  const local = state?.local === true;
  const access = useCloudflareAccess(cf, setCf, local);
  const [keyDirty, setKeyDirty] = useState(false);
  const [agentDirty, setAgentDirty] = useState(false);
  const [leave, setLeave] = useState<(() => void) | null>(null);
  const privateWork = keyDirty || agentDirty;
  const dirty = access.dirty || privateWork;
  const picked = useRef(false);
  const ids = useId();
  useNow();

  const load = (live = () => true) => api.remote()
    .then((next) => { if (live()) setState(next); })
    .catch((e) => { if (live()) setError(e.message); });
  useEffect(() => {
    let live = true;
    load(() => live);
    api.cfRemote().then((next) => { if (live) setCf(next); }).catch((e) => { if (live) setCfError(e.message); });
    return () => { live = false; };
  }, []);
  // Open on the web address tab when that is the one in use (or half set up) and Tailscale is off.
  useEffect(() => {
    if (picked.current || !state || !cf) return;
    picked.current = true;
    if ((cf.enabled || cf.stage) && !state.enabled) setTab("cloudflare");
  }, [state, cf]);
  // Restore after the confirmation's focus trap has returned focus to its opener.
  const focusTab = (t: Tab) => document.getElementById(`${ids}-tab-${t}`)?.focus();
  const confirming = useRef(false);
  useEffect(() => {
    if (confirming.current && !leave) focusTab(tab);
    confirming.current = !!leave;
  }, [leave, tab]);
  const pick = (t: Tab) => {
    picked.current = true;
    const select = () => {
      setTab(t);
      focusTab(t);
    };
    if (t !== tab && privateWork) setLeave(() => select);
    else select();
  };

  const recheck = async () => {
    setChecking(true);
    setError(null);
    await load();
    setChecking(false);
  };

  const toggle = async (enabled: boolean) => {
    if (!local) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.setRemote(enabled);
      setState(next);
      if (next.warning) toast(`Phone access is off, but ${next.warning}`, { tone: "error" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const on = !!state?.enabled && !!state.url;
  // Phone access is on, but Tailscale on this Mac isn't running (or can't be asked), so the phone can't connect.
  const tsDown = on && (state!.tailscale === "stopped" || state!.tailscale === "unavailable");
  // Tailscale runs, but its link to the board is gone or taken and the board couldn't put it back.
  const linkDown = on && !tsDown && !!state!.serveProblem;
  const down = tsDown || linkDown;
  return (
    <Modal title="Phone access" onClose={onClose} focusDialog guard={dirty} guardKind="changes">
      <div className="tabs pa-tabs" role="tablist" aria-label="How the phone connects" onKeyDown={tabKeys(TABS, tab, pick)}>
        {TABS.map((t) => (
          <button key={t} role="tab" id={`${ids}-tab-${t}`} aria-controls={`${ids}-panel`} aria-selected={tab === t} tabIndex={tab === t ? 0 : -1}
            className={tab === t ? "active" : ""} onClick={() => pick(t)}>
            {t === "tailscale" ? "Tailscale" : "Your web address"}
          </button>
        ))}
      </div>
      {tab === "cloudflare" ? (
        <div className="phone-access" role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-cloudflare`}>
          {!cf && !cfError && <div className="muted small"><span className="spinner" /> Checking…</div>}
          {cfError && !cf && <div className="form-error" role="alert">{cfError}</div>}
          <CloudflareAccess key={access.reset} state={cf} access={access}
            onOff={() => {
              const off = () => { void access.act("off", api.cfOff); };
              if (access.dirty || keyDirty) setLeave(() => off);
              else off();
            }}
            onPrivate={setKeyDirty} local={local} />
          {cf && <RemoteAgents cfOn={cf.enabled} onPrivate={setAgentDirty} onOpenTicket={onOpenTicket && ((board, id) => {
            if (dirty) setLeave(() => () => onOpenTicket(board, id));
            else onOpenTicket(board, id);
          })} />}
        </div>
      ) : (
      <div className="phone-access" role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-tailscale`}>
        <p className="muted small">Open the board from your phone over Tailscale. Same as <code>ckanban remote on</code>.</p>
        {!state && !error && <div className="muted small"><span className="spinner" /> Checking…</div>}
        {state && (
          <div className={`pa-state ${down ? "down" : on ? "on" : ""}`} role="status">
            <span className="pa-dot" aria-hidden />
            {tsDown
              ? state!.tailscale === "stopped" ? `Tailscale is off on this ${machine()} · phone can't connect` : `Can't check Tailscale on this ${machine()}`
              : linkDown ? "On, but Tailscale isn't sending your phone to the board" : on ? "On · Tailscale connected" : "Off"}
          </div>
        )}
        {linkDown && (
          <div className="pa-fix">
            <b>To fix it</b>
            <p>{state!.serveProblem}</p>
          </div>
        )}
        {tsDown && (
          <div className="pa-fix">
            <b>To fix it</b>
            <ol>
              <li>Open the <b>Tailscale</b> app on this {machine()}.</li>
              <li>Then press <b>Check again</b>.</li>
              <li>So it doesn't happen after a restart: Tailscale menu → Settings → <b>Launch Tailscale at login</b>.</li>
            </ol>
          </div>
        )}
        {on && !down && (
          <div className="pa-grid">
            {/* Generated on this Mac (qrcode-generator), no network. */}
            <div className="pa-qr" aria-label={`QR code for ${state!.url}`} role="img" dangerouslySetInnerHTML={{ __html: state!.qrSvg ?? "" }} />
            <div className="pa-info">
              <div className="pa-url">{state!.url}</div>
              <div className="pa-kv">Allowed login: <b>{state!.allowedLogin}</b></div>
              <div className="pa-kv">Last phone visit: <b>{state!.lastVisit ? timeAgo(state!.lastVisit) : "not yet"}</b></div>
            </div>
          </div>
        )}
        {state && !on && (
          <p className="small">
            Needs Tailscale on this {machine()} and your phone, signed in to the same account, with MagicDNS and HTTPS certificates
            turned on for your tailnet.
          </p>
        )}
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="pa-warn">Only devices on your tailnet signed in as you can open it. Never public (no Funnel).</div>
        <div className="form-actions">
          {state && !local ? (
            <span className="muted small">Turn phone access on or off on the {machine()}.</span>
          ) : on ? (
            <>
              <button className="btn" disabled={busy} onClick={() => toggle(false)}>{busy ? "Turning off…" : "Turn off"}</button>
              {down ? (
                <button className="btn primary" disabled={checking} onClick={recheck}>
                  {checking ? <><span className="spinner" /> Checking…</> : "Check again"}
                </button>
              ) : (
                <button className="btn primary" onClick={() => copy(state!.url!).then(() => toast("Link copied", { tone: "ok" }))}>Copy link</button>
              )}
            </>
          ) : (
            <button className="btn primary" disabled={busy || !state} onClick={() => toggle(true)}>{busy ? "Turning on…" : "Turn on"}</button>
          )}
        </div>
      </div>
      )}
      {leave && (
        <ConfirmDialog title="Discard changes?" confirmLabel="Discard"
          onCancel={() => setLeave(null)}
          onConfirm={() => { setLeave(null); leave(); }}>
          <p>Your changes here aren't saved yet.</p>
        </ConfirmDialog>
      )}
    </Modal>
  );
}
