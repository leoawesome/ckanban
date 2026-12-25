import { LoadState, SavedNote, useSavedFlash } from "../../components/formParts";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type ChannelState, type NotifyKind, type NotifyPatch, type NotifyState } from "../../lib/api";
import { helperApi, setHelperStatus, spendLine, useHelper, type FeedbackLine } from "./helper";
import { useAlertsMate, AlertsMateFace } from "./AlertsMate";
import { HelperStatusLine, PracticeAlert } from "../chat/Messages";
import { PhoneBar } from "../schedules/AutomationsDialog";
import { ChevronRightIcon } from "../../components/icons";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Modal } from "../../components/Modal";
import { PUSH_CHANGED } from "./push";
import { PushSection } from "./PushSection";
import { RecapSection, useRecapSetting } from "../recap/RecapSection";
import { SoundsSection, soundsOn } from "./SoundsSection";
import { Fold } from "../settings/settingsParts";
import { Select } from "../../components/Select";
import { timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { usePlanRate } from "../../hooks/usePlanTotals";
import { machine } from "../../lib/host";

const KINDS: { kind: NotifyKind; label: string }[] = [
  { kind: "questions", label: "Questions for you" },
  { kind: "proposal", label: "Proposal to review" },
  { kind: "review", label: "Ready for review" },
  { kind: "failed", label: "Run failed" },
  { kind: "stalled", label: "Run stalled (no output)" },
  { kind: "limit", label: "Usage limit hit" },
  { kind: "blocked", label: "Blocked / plan stuck" },
  { kind: "huddle", label: "Huddle asks you" },
  { kind: "reply", label: "A teammate replied in Planning" },
  { kind: "message", label: "Messages from a teammate" },
];

/** A fresh, hard-to-guess ntfy topic address. */
function randomTopic(): string {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `https://ntfy.sh/ckanban-${[...bytes].map((b) => abc[b % abc.length]).join("")}`;
}

/** A plain on/off switch (a checkbox styled as a switch). */
function Switch({ on, label, onChange, disabled }: { on: boolean; label: string; onChange: (on: boolean) => void; disabled?: boolean }) {
  return <input type="checkbox" role="switch" className="switch" aria-label={label} checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />;
}

/** One channel row: a dot (green when it can reach you), its name, one plain line and the switch; setup below when open. */
function ChannelRow({ ch, title, detail, onToggle, children }: {
  ch: ChannelState | undefined; title: string; detail?: string; onToggle: (on: boolean) => void; children?: ReactNode;
}) {
  if (!ch) return null;
  return (
    <div className="ch-row">
      <div className="ch-head">
        <span className={`ch-dot${ch.on && ch.ready ? " on" : ch.on ? " half" : ""}`} aria-hidden />
        <div className="grow">
          <div className="ch-ttl">{title}</div>
          <div className="muted small">{detail ?? ch.detail}</div>
        </div>
        <label className="ch-switch">
          <Switch on={ch.on} label={title} onChange={onToggle} />
        </label>
      </div>
      {children && <div className="ch-body">{children}</div>}
    </div>
  );
}

/** The grey line of "Where alerts reach me": every channel that is on; one that can't reach the user now is in the warning colour. */
function whereLine(channels: ChannelState[], json: boolean): ReactNode {
  const name = { mac: `This ${machine()}`, push: "phone", webhook: json ? "web address" : "ntfy" };
  // ntfy is on from the start, without an address: that is not set up yet, not broken.
  const on = channels.filter((c) => c.on && (c.name !== "webhook" || c.ready));
  if (!on.length) return "Off everywhere";
  return on.map((c, i) => {
    const text = i ? name[c.name] : name[c.name][0].toUpperCase() + name[c.name].slice(1);
    return <Fragment key={c.name}>{i > 0 && " · "}{c.ready ? text : <span className="warn">{text} not working</span>}</Fragment>;
  });
}

/**
 * Header menu → Notifications: five rows, a list on the left (desktop) or its own screen (phone). What I hear about (who
 * watches the alerts, the kinds, the model), Where alerts reach me (this Mac, phone push, and folded ntfy or a web address
 * with its format), My night with Focus mode, Sounds and coming back (kept on this device), and what the teammate that
 * watches knows about you. Picking one shows its settings on the right (desktop) or on a screen with a back arrow (phone),
 * like the Automations window. Every switch saves at once.
 */
export function NotificationsDialog({ profile, onClose, onOpenTeam, start }: {
  profile: string | null; onClose: () => void;
  /** Close and open this teammate in the Team screen, where who watches is picked. */
  onOpenTeam?: (name: string) => void;
  /** Open on this setting (on a phone, straight on its own screen); "push" (the Get started checklist) is Where alerts reach me. */
  start?: Pane | "push";
}) {
  const [state, setState] = useState<NotifyState | null>(null);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const { status } = useHelper();
  const { name, who, Who } = useAlertsMate();
  const phone = usePhone();
  /** The setting shown on the right (desktop) or on its own screen (phone, while phoneOpen). */
  const [pane, setPane] = useState<Pane>(start === "push" ? "where" : start ?? "hear");
  const [phoneOpen, setPhoneOpen] = useState(!!start);
  const [recapIsOn, setRecapIsOn] = useRecapSetting();

  /** Every setting here saves at once: "✓ Saved" shows for a moment after each one. */
  const saved = useSavedFlash();
  const load = () => {
    setError(null);
    api.notify().then((s) => { setState(s); setUrl(s.webhookUrl); }).catch((e) => setError(e.message));
  };
  useEffect(() => {
    load();
    // Turning this device on or off decides whether the macOS banner is used.
    const refresh = () => void api.notify().then((s) => setState((cur) => (cur ? { ...cur, ...s, webhookUrl: cur.webhookUrl } : s))).catch(() => {});
    window.addEventListener(PUSH_CHANGED, refresh);
    return () => window.removeEventListener(PUSH_CHANGED, refresh);
  }, []);

  const save = async (patch: NotifyPatch) => {
    setError(null);
    try {
      const next = await api.setNotify(patch);
      setState(next);
      saved.flash();
      if ("helper" in patch || "push" in patch || "webhookOn" in patch || "mac" in patch) {
        void helperApi.status().then(setHelperStatus, () => {});
      }
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  const saveUrl = async (next = url) => {
    if (!state || next.trim() === state.webhookUrl) return true;
    setBusy("save");
    const ok = await save({ webhookUrl: next, ...(next.trim() && !state.webhookOn ? { webhookOn: true } : {}) });
    setBusy(null);
    return ok;
  };

  const test = async () => {
    if (!(await saveUrl())) return;
    setBusy("test");
    try {
      const r = await api.testNotify(profile);
      setState(r.state);
      if (r.error) setError(r.error);
      else toast("Test message sent to every channel that's on", { tone: "ok" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const ch = (name: ChannelState["name"]) => state?.channels?.find((c) => c.name === name);
  const json = state?.format === "json" || (state?.format === "auto" && !!url && !/ntfy/i.test(url));
  const items: PaneItem[] = state ? [
    { id: "hear", title: "What I hear about", sub: `${state.helper ? Who : "Nobody"} watches · ${KINDS.filter((k) => state.kinds?.[k.kind]).length} of ${KINDS.length} kinds` },
    { id: "where", title: "Where alerts reach me", sub: whereLine(state.channels ?? [], json) },
    { id: "night", title: "My night", sub: status ? `Quiet ${status.night.start} to ${status.night.end}` : "Quiet hours and Focus mode" },
    { id: "device", title: "Sounds and coming back", sub: `Sounds ${soundsOn() ? "on" : "off"} · list of changes ${recapIsOn ? "on" : "off"}` },
    { id: "knows", title: `What ${who} knows about you`, sub: "Preferences it always follows" },
  ] : [];
  const cur = items.find((i) => i.id === pane) ?? items[0];
  const open = (id: Pane) => { setPane(id); setPhoneOpen(true); };
  const detail = phone && phoneOpen && !!cur;

  // Feedback belongs to the user across boards and changes of watcher.
  const preference = usePreference(!!state && cur?.id === "knows" && (!phone || detail));
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  // The footer may finish saving a URL after another preference edit.
  const dirty = useRef(false);
  dirty.current = !!preference.draft.text.trim();
  const exit = (action: () => void) => {
    if (dirty.current) setDiscard(() => action);
    else action();
  };

  const body = state && cur && (() => {
    switch (cur.id) {
      case "hear":
        return (<>
          <section className="hs-card">
            <div className="ch-head">
              <AlertsMateFace name={name} size={40} />
              <div className="grow">
                <div className="ch-ttl big">{Who} watches your alerts</div>
                <div className="muted small">Groups routine waits into summaries. Interrupts you and keeps reminding only when something is urgent.</div>
              </div>
              <Switch on={state.helper} label="Watch my alerts" onChange={(on) => void save({ helper: on })} />
            </div>
            <HelperStatusLine status={status} reach={false} />
            {name && onOpenTeam && <div><button type="button" className="link-btn small" onClick={() => exit(() => onOpenTeam(name))}>Change who watches in Team</button></div>}
            {status?.on && (
              <div className="ch-head hs-sep hs-stack">
                <div className="grow">
                  <div className="ch-ttl">See what an urgent alert looks like</div>
                  <div className="muted small">Sends a pretend alert now and one reminder a minute later, like a real one. Tap Stop reminders to stop it.</div>
                </div>
                <PracticeAlert compact />
              </div>
            )}
          </section>
          <section className="hs-card">
            <div className="ch-ttl">{state.helper ? `Things ${who} may tell you about` : "Notify me about"}</div>
            <div className="notify-kinds">
              {KINDS.map(({ kind, label }) => (
                <label key={kind} className="board-switch">
                  <input type="checkbox" checked={!!state.kinds?.[kind]} onChange={(e) => void save({ kinds: { [kind]: e.target.checked } })} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </section>
          <ModelRow />
        </>);
      case "where":
        return (<>
          <div className="hs-warn small">Alerts need this {machine()} on and awake. A closed lid means no alerts.</div>
          <section className="hs-card ch-list">
            <ChannelRow ch={ch("mac")} title={`This ${machine()}`} onToggle={(on) => void save({ mac: on })} />
            <ChannelRow ch={ch("push")} title="Phone push" onToggle={(on) => void save({ push: on })}>
              {state.push && <PushSection profile={profile} />}
            </ChannelRow>
            {state.push && (
              <div className="ch-row">
                <div className="ch-head">
                  <div className="grow">
                    <div className="ch-ttl">Hide the text in phone alerts</div>
                    <div className="muted small">Alerts say only that something needs you. For every phone and browser under Phone push.</div>
                  </div>
                  <label className="ch-switch">
                    <Switch on={!!state.hidePhoneText} label="Hide the text in phone alerts" onChange={(on) => void save({ hidePhoneText: on })} />
                  </label>
                </div>
              </div>
            )}
            {state.push && (
              <div className="ch-row">
                <div className="ch-head">
                  <div className="grow">
                    <div className="ch-ttl">Send messages from the alert</div>
                    <div className="muted small">{state.hidePhoneText ? "Off while the text is hidden: you couldn't see what you send."
                      : "When a teammate has a message ready for someone, its alert on an Android phone shows Send. To change the text first, tap the alert. Send may work while the phone is locked."}</div>
                  </div>
                  <label className="ch-switch">
                    <Switch on={!!state.sendFromAlerts} label="Send messages from the alert" disabled={!!state.hidePhoneText} onChange={(on) => void save({ sendFromAlerts: on })} />
                  </label>
                </div>
              </div>
            )}
          </section>
          <Fold title="Another app or web address" inside={state.webhookOn && !state.webhookUrl ? "ntfy is on, but has no address yet" : "ntfy, a free phone app, or your own tools"}
            holds={state.webhookOn && !!state.webhookUrl}>
            <section className="hs-card ch-list">
              <ChannelRow ch={ch("webhook")} title={json ? "Web address" : "ntfy"} detail={json ? undefined : ch("webhook")?.ready ? ch("webhook")?.detail : "A free phone app. It shows the full message."}
                onToggle={(on) => void (on && !url ? (setUrl(state.ntfyTopicSuggestion), save({ webhookUrl: state.ntfyTopicSuggestion, webhookOn: true })) : save({ webhookOn: on }))}>
                {state.webhookOn && (
                  <>
                    <div className="small">{json ? "Messages go to this address:" : "Install the ntfy app and subscribe to this topic:"}</div>
                    <div className="hs-inline">
                      <input className="mono" value={url} data-saved={state.webhookUrl} onChange={(e) => setUrl(e.target.value)} onBlur={() => void saveUrl()}
                        placeholder="https://ntfy.sh/your-secret-topic" spellCheck={false} autoComplete="off" aria-label="ntfy topic address"
                        type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" />
                      {!json && <button type="button" className="btn small" onClick={() => { const t = randomTopic(); setUrl(t); void saveUrl(t); }}>New topic</button>}
                      <button type="button" className="btn small" disabled={!!busy || !url.trim()} onClick={() => void test()}>{busy === "test" ? "Sending…" : "Send test"}</button>
                    </div>
                    {!json && !state.webhookUrl && (
                      <div className="hs-suggest small">
                        <span>A random topic for you:</span> <code>{state.ntfyTopicSuggestion}</code>
                        <button type="button" className="btn small primary" onClick={() => { setUrl(state.ntfyTopicSuggestion); void saveUrl(state.ntfyTopicSuggestion); }}>Use it</button>
                      </div>
                    )}
                    {!json && <div className="hs-warn small">{state.ntfyWarning}</div>}
                  </>
                )}
              </ChannelRow>
              <div className="ch-row">
                <div className="ch-head hs-stack">
                  <div className="grow">
                    <div className="ch-ttl">Message format</div>
                    <div className="muted small">JSON is for your own tools: the web address gets each message as JSON instead of ntfy text.</div>
                  </div>
                  <Select ariaLabel="Message format" value={state.format} onChange={(format) => void save({ format })}
                    options={[
                      { value: "auto", label: "Pick by address", hint: "ntfy when the address has “ntfy” in it" },
                      { value: "ntfy", label: "ntfy" },
                      { value: "json", label: "JSON" },
                    ]} />
                </div>
              </div>
            </section>
          </Fold>
          <span className="muted small">
            Links open the message on your phone when Phone access is on, else on this {machine()}.
            {state.lastSentAt && <> Last sent {timeAgo(state.lastSentAt)}.</>}
          </span>
        </>);
      case "night":
        return (
          <>
            <NightSection />
            <section className="hs-card">
              <div className="ch-ttl">Focus mode</div>
              <div className="muted small">{state.focusHint}</div>
            </section>
          </>
        );
      case "device":
        return (<>
          <SoundsSection onSaved={saved.flash} />
          <RecapSection on={recapIsOn} onChange={setRecapIsOn} />
        </>);
      case "knows":
        return <KnowsSection {...preference} />;
    }
  })();

  const testButton = (
    <button type="button" className="btn" disabled={!state || !!busy} onClick={() => void test()}>{busy === "test" ? "Sending…" : "Send test message"}</button>
  );
  const errorLine = error && <div className="form-error notify-err" role="alert">{error}</div>;

  const modal = (
    <Modal title={detail ? cur.title : "Notifications"} onClose={() => exit(onClose)} focusDialog wide className="auto-modal notify-modal" bare={detail}>
      {!state && <LoadState error={error} onRetry={load} />}
      {state && (
        <form className="auto-wrap helper-settings" onSubmit={(e) => { e.preventDefault(); void saveUrl(); }}>
          {!detail && (
            <div className="auto-side">
              {state.reachLine && (
                <button type="button" className="helper-status warn notify-reach" onClick={() => open("where")}>
                  <i aria-hidden /><span>{state.reachLine}. Turn on a phone channel.</span><ChevronRightIcon size={16} aria-hidden />
                </button>
              )}
              <div className="auto-list" role="list" aria-label="Notification settings">
                {items.map((it) => (
                  <button key={it.id} type="button" role="listitem" className={`auto-item${!phone && cur?.id === it.id ? " sel" : ""}`}
                    aria-current={!phone && cur?.id === it.id ? "true" : undefined} onClick={() => open(it.id)}>
                    <span className="auto-item-main">
                      <span className="auto-item-name">{it.title}</span>
                      <span className="auto-item-sub">{it.sub}</span>
                    </span>
                    {phone && <ChevronRightIcon size={16} className="auto-chev" />}
                  </button>
                ))}
              </div>
              {phone && (
                <div className="auto-side-actions">
                  {errorLine}
                  {testButton}
                </div>
              )}
            </div>
          )}
          {(!phone || detail) && cur && (
            <div className="auto-main">
              {phone && <PhoneBar title={cur.title} onBack={() => setPhoneOpen(false)}><SavedNote shown={saved.shown} className="notify-saved" /></PhoneBar>}
              <div className="auto-pane notify-pane form">
                {phone && errorLine}
                {body}
              </div>
              {!phone && (
                <div className="auto-foot">
                  {error ? <span className="auto-foot-note err">{error}</span>
                    : <span className="auto-foot-note">Changes save as you make them. <SavedNote shown={saved.shown} /></span>}
                  {testButton}
                  <button type="button" className="btn ghost" disabled={busy === "save"} onClick={async () => { if (await saveUrl()) exit(onClose); }}>Close</button>
                </div>
              )}
            </div>
          )}
        </form>
      )}
    </Modal>
  );
  return (
    <>
      {modal}
      {discard && (
        <ConfirmDialog title="Discard draft?" confirmLabel="Discard" backEntry={false} onCancel={() => setDiscard(null)} onConfirm={discard}>
          <p>{preference.adding ? "Closing won’t cancel the save. Any unsent edits will be lost." : "Your unsent preference will be lost."}</p>
        </ConfirmDialog>
      )}
    </>
  );
}

type Pane = "hear" | "where" | "night" | "device" | "knows";
/** One row in the Notifications list. */
type PaneItem = { id: Pane; title: string; sub: ReactNode };

/** My night: quiet hours (the Mac's time zone) and whether you may be woken when harm grows while you sleep. */
function NightSection() {
  const { status } = useHelper();
  const [start, setStart] = useState(status?.night.start ?? "22:00");
  const [end, setEnd] = useState(status?.night.end ?? "07:00");
  const [error, setError] = useState<string | null>(null);
  const saved = useSavedFlash();
  useEffect(() => {
    if (!status) return;
    setStart(status.night.start);
    setEnd(status.night.end);
  }, [status?.night.start, status?.night.end]);
  const save = async (patch: Parameters<typeof helperApi.settings>[0]) => {
    setError(null);
    try {
      setHelperStatus(await helperApi.settings(patch));
      saved.flash();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const saveNight = () => {
    if (!status || (start === status.night.start && end === status.night.end)) return;
    void save({ night: { start, end } });
  };
  if (!status) return null;
  return (
    <section className="hs-card">
      <div className="ch-head hs-stack">
        <div className="grow">
          <div className="ch-ttl">Quiet hours <SavedNote shown={saved.shown} /></div>
          <div className="muted small">In this {machine()}'s time zone.</div>
        </div>
        <div className="hs-times">
          <input type="time" className="hs-time" value={start} data-saved={status.night.start} onChange={(e) => setStart(e.target.value)} onBlur={saveNight} aria-label="Night starts" />
          <span className="muted">to</span>
          <input type="time" className="hs-time" value={end} data-saved={status.night.end} onChange={(e) => setEnd(e.target.value)} onBlur={saveNight} aria-label="Night ends" />
        </div>
      </div>
      {/* One label: a tap on the text toggles the switch too. */}
      <label className="ch-head hs-sep ch-switch-row">
        <span className="grow">
          <span className="ch-ttl">Wake me at night if it gets worse while I sleep</span>
          <span className="muted small">
            For example, customers being billed twice. Off means everything waits until morning.
            {status.nightOptIn === null && " You haven't chosen yet, so it's off."}
          </span>
        </span>
        <Switch on={status.nightOptIn === true} label="Wake me at night" onChange={(on) => void save({ nightOptIn: on })} />
      </label>
      {error && <div className="form-error small" role="alert">{error}</div>}
    </section>
  );
}

function usePreference(visible: boolean) {
  const [lines, setLines] = useState<FeedbackLine[] | null>(null);
  const [draft, setDraft] = useState({ text: "" });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<"add" | "remove" | null>(null);
  const writing = useRef(false);
  const generation = useRef(0);
  const { status } = useHelper();

  useEffect(() => {
    if (!visible) return;
    const read = ++generation.current;
    helperApi.feedback().then(
      (r) => { if (read === generation.current) setLines(r.lines); },
      (e) => { if (read === generation.current && !writing.current) setError(e.message); },
    );
  }, [visible, status]);

  const write = async (id?: string) => {
    const text = draft.text.trim();
    if (writing.current || (id === undefined && !text)) return;
    writing.current = true;
    setPending(id === undefined ? "add" : "remove");
    setError(null);
    try {
      const result = await (id === undefined ? helperApi.addFeedback(text) : helperApi.removeFeedback(id));
      // Older snapshots must not roll back this write, even after switching panes.
      generation.current++;
      setLines(result.lines);
      // Each edit creates a distinct revision, even if the user retypes the same words.
      if (id === undefined) setDraft(current => current === draft ? { text: "" } : current);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      writing.current = false;
      setPending(null);
    }
  };
  return { lines, draft, setDraft, error, pending, adding: pending === "add", write };
}

function KnowsSection({ lines, draft, setDraft, error, pending, adding, write }: ReturnType<typeof usePreference>) {
  const { who } = useAlertsMate();
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="hs-card ch-list">
      {lines?.length === 0 && <div className="ch-row muted small">Nothing yet. Add lasting preferences {who} should always follow, like "Pricing questions are always urgent." Not for one-off requests.</div>}
      {lines?.map((l) => (
        <div key={l.id} className="ch-row ch-head">
          <span className="grow small">{l.text}</span>
          <button type="button" className="btn small ghost" disabled={!!pending} onClick={() => void write(l.id)}>Remove</button>
        </div>
      ))}
      <div className="ch-row ch-head">
        <input className="grow" ref={input} value={draft.text} onChange={(e) => setDraft({ text: e.target.value })} placeholder="A lasting preference, like: never wake me for docs" maxLength={300}
          aria-label={`Add something ${who} should know`} onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (!e.repeat) void write();
          }} />
        <button type="button" className="btn small primary" disabled={!!pending || !draft.text.trim()}
          onKeyDown={(e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
          onClick={() => { input.current?.focus(); void write(); }}>{adding ? "Adding…" : "Add"}</button>
      </div>
      {error && <div className="form-error small" role="alert">{error}</div>}
    </section>
  );
}

/** What I hear about → the model for watching the alerts: Sonnet (careful) or Haiku (cheaper). Only counts while that teammate runs on
 *  Claude; on another AI it gets that AI's light model. */
function ModelRow() {
  const { status } = useHelper();
  const rate = usePlanRate();
  if (!status || (status.ai && status.ai !== "claude")) return null;
  return (
    <section className="hs-card">
      <div className="ch-head hs-stack">
        <div className="grow">
          <div className="ch-ttl">Model for alerts</div>
          {spendLine(status.today, rate) && <div className="muted small">{spendLine(status.today, rate)}</div>}
        </div>
        <Select ariaLabel="Model for alerts" value={status.model}
          onChange={(model) => void helperApi.settings({ model }).then(setHelperStatus, (e) => toast((e as Error).message, { tone: "error" }))}
          options={[
            { value: "sonnet", label: "Sonnet (careful, recommended)" },
            { value: "haiku", label: "Haiku (cheaper, less careful)" },
          ]} />
      </div>
    </section>
  );
}
