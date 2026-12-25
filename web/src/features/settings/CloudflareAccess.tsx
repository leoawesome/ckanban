import { useEffect, useId, useState, type FormEvent } from "react";
import { api, copy, safeHref, type CfStage, type CfState } from "../../lib/api";
import { timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { CheckIcon, ExternalIcon } from "../../components/icons";
import { PhoneSteps } from "./PhoneSteps";
import { machine } from "../../lib/host";

/** Plain words for each setup step (the server's `label` is the fallback). */
const STEP_TEXT: Record<CfStage["id"], { label: string; hint: string }> = {
  key: { label: "Cloudflare key", hint: "Lets the board make the address and the login rule in your Cloudflare account." },
  domain: { label: "Your domain on Cloudflare", hint: "The address must be on a domain you already have on Cloudflare." },
  zeroTrust: { label: "Free Zero Trust plan", hint: "Cloudflare's email login. It costs $0, but Cloudflare asks for a card on file." },
  // Getters: the computer's name is known only once the page has loaded.
  cloudflared: { get label() { return `Cloudflare connector on this ${machine()}`; }, hint: "The board installs it for you." },
  tunnel: { get label() { return `Private link to this ${machine()}`; }, hint: "The board makes it in your Cloudflare account." },
  address: { label: "The address", hint: "The board points the address at the private link." },
  login: { label: "Email login rule", hint: "Only the emails you list can get in." },
  connector: { label: "Connected", hint: "The board starts the connector and checks that Cloudflare sees it." },
};

const DASHBOARD = "https://dash.cloudflare.com/";

const splitEmails = (s: string) => s.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean);

type Draft = { host?: string; emails?: string; originalEmails?: string; editEmails?: boolean };

// Own requests and ordinary edits for the lifetime of the dialog. The key stays in the mounted panel only.
export function useCloudflareAccess(state: CfState | null, setState: (s: CfState) => void, local: boolean) {
  const [draft, setDraft] = useState<Draft>({});
  const [reset, setReset] = useState(0);
  const host = state?.hostname ?? "";
  const emails = state?.allowedEmails.join(", ") ?? "";
  // Saving replaces the entire list. Never infer which entries to grant or remove.
  const conflict = draft.originalEmails !== undefined && draft.originalEmails !== emails && draft.emails !== emails;
  const dirty = (draft.host ?? host) !== host || (draft.emails ?? emails) !== emails;
  const [busy, setBusy] = useState<null | "key" | "setup" | "off" | "emails" | "check">(null);
  const [error, setError] = useState<string | null>(null);
  // The setup runs on in the daemon (202): read the status until it stops working.
  const working = !!state?.working;
  useEffect(() => {
    if (!working) return;
    let live = true;
    let polling = false;
    const t = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const next = await api.cfRemote();
        if (live) setState(next);
      } catch { /* retry on the next tick */ }
      finally { polling = false; }
    }, 1500);
    return () => { live = false; clearInterval(t); };
  }, [working, setState]);

  const act = async (what: NonNullable<typeof busy>, fn: () => Promise<CfState>) => {
    if (!local || busy || (conflict && (what === "emails" || what === "setup"))) return null;
    setBusy(what);
    setError(null);
    try {
      const next = await fn();
      if (what === "setup" || what === "emails" || what === "off" ||
          next.hostname !== state?.hostname || next.enabled !== state?.enabled ||
          next.teamDomain !== state?.teamDomain || next.url !== state?.url) {
        setDraft({});
        // Remount the panel to clear private input and replacement mode only after success.
        setReset((n) => n + 1);
      }
      setState(next);
      if (next.warning) toast(next.warning, { tone: "error" });
      return next;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  };

  return { busy, error, working, act, dirty, reset, conflict, draft, setDraft, host, emails };
}

/** Header menu → Phone access → Your web address. */
export function CloudflareAccess({ state, access, local, onOff, onPrivate }: {
  state: CfState | null;
  access: ReturnType<typeof useCloudflareAccess>;
  local: boolean | undefined;
  onOff: () => void;
  onPrivate: (dirty: boolean) => void;
}) {
  const { busy, error, working, act, conflict, draft, setDraft } = access;
  const host = draft.host ?? access.host;
  const emails = draft.emails ?? access.emails;
  const editEmails = local && draft.editEmails;
  const [key, setKey] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [fieldErr, setFieldErr] = useState<{ host?: string; emails?: string }>({});
  const ids = useId();
  const hasKey = !!key;
  useEffect(() => {
    onPrivate(hasKey);
    return () => onPrivate(false);
  }, [hasKey, onPrivate]);

  if (!state) return null;

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!key.trim()) return;
    if (await act("key", () => api.cfSaveKey(key.trim()))) {
      setKey("");
      setReplacingKey(false);
    }
  };

  const startSetup = () => {
    const h = host.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    const list = splitEmails(emails);
    const errs: typeof fieldErr = {};
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h)) errs.host = "Type a full address, like board.yourname.com.";
    if (!list.length || list.some((m) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m))) errs.emails = "Type at least one email address, separated by commas.";
    setFieldErr(errs);
    if (errs.host || errs.emails) return;
    act("setup", () => api.cfSetup(h, list));
  };

  const saveEmails = async () => {
    const list = splitEmails(emails);
    if (!list.length || list.some((m) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m))) {
      setFieldErr({ emails: "Type at least one email address, separated by commas." });
      return;
    }
    setFieldErr({});
    await act("emails", () => api.cfEmails(list));
  };

  const errId = (f: string) => `${ids}-${f}-err`;
  const review = conflict && (
    <div className="pa-fix" role="alert" style={{ overflowWrap: "anywhere" }}>
      <b>The allowed emails changed.</b>
      <p>Current list: {access.emails || "None"}</p>
      <p>Your list: {emails || "None"}</p>
      <p>Saving replaces the current list. Anyone left out loses access.</p>
      <div className="pa-edit">
        <button className="btn" disabled={!!busy} onClick={() => setDraft({ ...draft, originalEmails: access.emails })}>Keep my list</button>
        <button className="btn" disabled={!!busy} onClick={() => setDraft({ ...draft, emails: undefined, originalEmails: undefined })}>Use current list</button>
      </div>
    </div>
  );
  const emailsField = (
    <label className="pa-field">
      <span>Who may open the board</span>
      <input type="text" inputMode="email" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={emails}
        onChange={(e) => setDraft({ ...draft, emails: e.target.value,
          originalEmails: e.target.value === access.emails ? undefined : draft.originalEmails ?? access.emails })} placeholder="you@example.com" disabled={!!busy || working}
        aria-invalid={!!fieldErr.emails} aria-describedby={fieldErr.emails ? errId("emails") : `${ids}-emails-help`} />
      {fieldErr.emails
        ? <span className="pa-field-err" id={errId("emails")}>{fieldErr.emails}</span>
        : <span className="pa-help" id={`${ids}-emails-help`}>Cloudflare sends a one-time code to these emails. Separate them with commas.</span>}
    </label>
  );

  // ---- On ----
  if (state.enabled) {
    const conn = state.stages.find((s) => s.id === "connector");
    const down = conn?.state === "failed" || state.connected === false;
    const downWhy = conn?.state === "failed" && conn.message ? conn.message
      : `Cloudflare doesn't see the connector on this ${machine()} right now. It usually comes back within a minute; if not, restart the board.`;
    return (
      <>
        <div className={`pa-state ${down ? "down" : "on"}`} role="status">
          <span className="pa-dot" aria-hidden />
          {down ? "On, but your phone can't reach the board right now" : "On · email login checked"}
        </div>
        {down && <div className="pa-fix"><b>What's wrong</b><p>{downWhy}</p></div>}
        <div className="pa-grid">
          {state.qrSvg && <div className="pa-qr" aria-label={`QR code for ${state.url}`} role="img" dangerouslySetInnerHTML={{ __html: state.qrSvg }} />}
          <div className="pa-info">
            {state.qrSvg && !down && !editEmails && <PhoneSteps />}
            <div className="pa-url">{state.url}</div>
            {editEmails ? (
              <div className="pa-edit">
                {emailsField}
                {review}
                <div className="pa-row">
                  <button className="btn" disabled={!!busy} onClick={() => { setDraft({}); setFieldErr({}); }}>Cancel</button>
                  <button className="btn primary" disabled={!!busy || conflict} onClick={saveEmails}>{busy === "emails" ? "Saving…" : "Save emails"}</button>
                </div>
              </div>
            ) : (
              <div className="pa-kv pa-kv-row">
                <span>Allowed: <b>{state.allowedEmails.join(", ")}</b></span>
                {local && <button className="btn small" onClick={() => setDraft({ editEmails: true })}>Change</button>}
              </div>
            )}
            <div className="pa-kv">Last phone visit: <b>{state.lastVisit ? timeAgo(state.lastVisit) : "not yet"}</b></div>
          </div>
        </div>
        <p className="small muted">
          If you add this address as an app on a phone that already has the Tailscale one, remove the old app, or alerts arrive twice.
        </p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="pa-warn">Nobody gets in without the email code from Cloudflare. If the login check breaks, the board says no to everyone.</div>
        <div className="form-actions pa-actions">
          {!local ? (
            local === false && <span className="muted small">Turn it on or off on the {machine()}.</span>
          ) : (
            <>
              <button className="btn" disabled={!!busy} onClick={onOff}>{busy === "off" ? "Turning off…" : "Turn off"}</button>
              {down ? (
                <button className="btn primary" disabled={!!busy} onClick={() => act("check", api.cfRemote)}>
                  {busy === "check" ? <><span className="spinner" /> Checking…</> : "Check again"}
                </button>
              ) : (
                <button className={editEmails ? "btn" : "btn primary"} onClick={() => copy(state.url!).then(() => toast("Link copied", { tone: "ok" }))}>Copy link</button>
              )}
            </>
          )}
        </div>
      </>
    );
  }

  // ---- Setting up (not started, running, stopped half way) ----
  const started = !!state.stage;
  const failed = !working && state.stages.some((s) => s.state === "failed");
  const asks = !working && state.stages.some((s) => s.state === "needsYou" && s.id !== "key");
  const keyNeeded = !state.keySaved || replacingKey;
  const n = state.stages.findIndex((s) => s.state !== "done");
  return (
    <>
      <p className="muted small">
        Open the board at your own address, like board.yourname.com, with no app on the phone. Cloudflare asks for your email before anyone gets in.
      </p>
      {started && !working && (
        <div className={`pa-state ${failed ? "down" : asks ? "ask" : ""}`} role="status">
          <span className="pa-dot" aria-hidden />
          {failed ? "Setup stopped half way · see the step below" : asks ? "Setup waits for you · see the step below" : "Setup is half done · press Resume to carry on"}
        </div>
      )}
      {started && !working && state.error && !state.stages.some((s) => s.message) && (
        <div className="pa-fix"><b>What's wrong</b><p>{state.error}</p></div>
      )}
      {working && <div className="pa-state" role="status"><span className="spinner" aria-hidden /> Setting up… this takes up to a minute</div>}
      <ol className="pa-steps">
        {state.stages.map((s, i) => {
          const text = STEP_TEXT[s.id] ?? { label: s.label, hint: "" };
          const isKey = s.id === "key";
          const stuck = s.state === "failed" || s.state === "needsYou";
          // A missing key is the normal first step, not a problem: it keeps its number.
          const alarm = s.state === "failed" || (s.state === "needsYou" && !isKey);
          const tone = s.state === "failed" ? "alarm" : alarm ? "ask" : "";
          const now = stuck || s.state === "working" || (isKey && keyNeeded);
          return (
            <li key={s.id} className={`pa-step ${s.state} ${now ? "now" : ""} ${tone}`} aria-current={i === n ? "step" : undefined}>
              <span className="pa-ic" aria-hidden>
                {s.state === "done" && !(isKey && replacingKey) ? <CheckIcon size={14} /> : s.state === "working" ? <span className="spinner" /> : alarm ? "!" : i + 1}
              </span>
              <div className="pa-step-body">
                <b>{text.label}<span className="sr-only">{` · ${s.state === "needsYou" ? "needs you" : s.state === "todo" ? "to do" : s.state}`}</span></b>
                {isKey && keyNeeded && local ? (
                  <form className="pa-key" onSubmit={saveKey}>
                    <ol className="pa-howto">
                      <li>Open the key page and sign in to Cloudflare if it asks.</li>
                      <li>If you like, set <b>Zone Resources</b> to just your domain first, so the key can only change that one. Then press <b>Continue to summary</b> and <b>Create Token</b>.</li>
                      <li>Copy the key and paste it here. The board keeps it on this {machine()} and never shows it again.</li>
                    </ol>
                    <a className="btn icon-label pa-link" href={safeHref(state.keyUrl)} target="_blank" rel="noreferrer">Open the key page <ExternalIcon size={12} aria-hidden /></a>
                    <label className="pa-field">
                      <span>Cloudflare key</span>
                      <div className="pa-row">
                        <input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} disabled={!!busy} />
                        <button className="btn primary" type="submit" disabled={!!busy || !key.trim()}>{busy === "key" ? "Checking…" : "Save key"}</button>
                      </div>
                    </label>
                    {replacingKey && <button type="button" disabled={!!busy} className="btn ghost small" onClick={() => { setReplacingKey(false); setKey(""); }}>Keep the saved key</button>}
                  </form>
                ) : stuck && s.message ? (
                  <>
                    <small className="pa-msg">{s.message}</small>
                    {!isKey && (
                      <a className="btn icon-label pa-link" href={safeHref(s.link ?? DASHBOARD)} target="_blank" rel="noreferrer">
                        {s.id === "zeroTrust" ? "Open Zero Trust" : "Open the Cloudflare dashboard"} <ExternalIcon size={12} aria-hidden />
                      </a>
                    )}
                  </>
                ) : (
                  <small>
                    {text.hint}
                    {isKey && s.state === "done" && local && !working && !started && (
                      <> <button className="link-btn" onClick={() => setReplacingKey(true)}>Use another key</button></>
                    )}
                  </small>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {!working && (
        <div className="pa-fields">
          <label className="pa-field">
            <span>Address</span>
            <input type="text" inputMode="url" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={host}
              onChange={(e) => setDraft({ ...draft, host: e.target.value })} placeholder="board.yourname.com" disabled={!!busy || !local || (started && !!state.hostname)}
              aria-invalid={!!fieldErr.host} aria-describedby={fieldErr.host ? errId("host") : `${ids}-host-help`} />
            {fieldErr.host
              ? <span className="pa-field-err" id={errId("host")}>{fieldErr.host}</span>
              : <span className="pa-help" id={`${ids}-host-help`}>{started && state.hostname ? "To use another address, press Undo first." : "A new name on your domain. The board makes it; it must not be in use yet."}</span>}
          </label>
          {local && emailsField}
          {local && review}
        </div>
      )}
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="pa-warn">Nobody gets in without the email code from Cloudflare. If the login check breaks, the board says no to everyone.</div>
      <div className="form-actions pa-actions">
        {!local ? (
          local === false && <span className="muted small">Set it up on the {machine()}.</span>
        ) : working ? (
          <button className="btn primary" disabled><span className="spinner" /> Setting up…</button>
        ) : (
          <>
            {started && <button className="btn" disabled={!!busy} onClick={onOff}>{busy === "off" ? "Undoing…" : "Undo"}</button>}
            <button className="btn primary" disabled={!!busy || conflict || !state.keySaved || replacingKey} onClick={startSetup}>
              {busy === "setup" ? "Starting…" : !started ? "Set up" : failed || asks ? "Try again" : "Resume"}
            </button>
          </>
        )}
      </div>
    </>
  );
}
