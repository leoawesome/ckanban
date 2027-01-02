import { usePhoneDetail } from "../../app/PhonePage";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, type AiId, type Connection, type ConnectionsState } from "../../lib/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChevronLeftIcon, CloseIcon, WarnIcon } from "../../components/icons";
import { useFormDirty, useModalClose } from "../../components/Modal";
import { useBackEntry } from "../../app/backEntry";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { useKeepFocusVisible } from "../../hooks/useKeepFocusVisible";
import { usePhone } from "../../hooks/usePhone";
import { offeredAis, useProviders } from "../../hooks/useProviders";
import { timeAgo } from "../../lib/time";
import { SAVED_SHOW_MS, unsavedText } from "../settings/boardSettingsText";
import { AI_IDS, AI_NAMES, aiOffReason, changeWarning, connectionBadge, connectionHint, pageStatus, removeText, signInLabel } from "./connectionText";

/** What Save sends, as text to compare part by part. The order in which boards were picked is no change. */
const parts = (name: string, ais: Connection["ais"], automations: boolean, boards: Connection["boards"]): string[] =>
  [name, ...AI_IDS.map((id) => String(ais[id])), String(automations), JSON.stringify(boards === "all" ? boards : [...boards].sort())];
const partsOf = (c: Connection) => parts(c.name, c.ais, c.automations, c.boards);

/**
 * One connection's page (mockup c): which AIs and automations may use it, on which boards, and its sign-in.
 * Switches and boards are saved together with Save, in a bar that shows as in Board settings: with a change, while
 * saving, on an error and for a moment after a save. Leaving with a change asks first. Sign in again, Sign out and
 * Remove act at once.
 */
export function ConnectionPage({ c, state, onBack, onChanged, onSignIn, signingIn, children }: {
  c: Connection;
  state: ConnectionsState;
  onBack: () => void;
  /** The connection changed on the server: reload the list. Null after Remove. */
  onChanged: (c: Connection | null) => Promise<void> | void;
  onSignIn: (c: Connection) => void;
  signingIn: boolean;
  /** What a sign-in said, at the end of the page. */
  children?: ReactNode;
}) {
  const close = useModalClose();
  const ids = useId();
  const theirs = offeredAis(useProviders());
  const [name, setName] = useState(c.name);
  const [renaming, setRenaming] = useState(false);
  const [ais, setAis] = useState(c.ais);
  const [automations, setAutomations] = useState(c.automations);
  const [allBoards, setAllBoards] = useState(c.boards === "all");
  const [picked, setPicked] = useState<string[]>(c.boards === "all" ? [] : c.boards);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirm, setConfirm] = useState<"remove" | "signout" | null>(null);
  // Opened from a scrolled list: start at the page's top bar.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.scrollIntoView({ block: "start" }); }, []);

  // The connection as last saved: the list the prop comes from may load after a save, or not at all.
  const [base, setBase] = useState(c);
  const show = (x: Connection) => {
    setBase(x);
    setName(x.name);
    setAis(x.ais);
    setAutomations(x.automations);
    setAllBoards(x.boards === "all");
    setPicked(x.boards === "all" ? [] : x.boards);
  };
  const was = partsOf(base);
  const now = parts(name.trim(), ais, automations, allBoards ? "all" : picked);
  const n = now.filter((v, i) => v !== was[i]).length;
  const dirty = busy || n > 0;
  useFormDirty(dirty);
  const ask = useDiscardAsk(dirty);
  const back = () => ask.leave(onBack);
  // Phone: Back goes to the list. When it asks instead, the page keeps a Back step, so the next Back asks again.
  const sharedHeader = usePhoneDetail(c.name);
  useBackEntry(usePhone(), back);
  // A change from elsewhere (another tab, the server's sign-in finishing) resets what is shown when nothing was edited here.
  useEffect(() => { if (n > 0) setBase(c); else show(c); }, [JSON.stringify(partsOf(c))]);
  useEffect(() => { if (n > 0) setSaved(false); }, [n]);
  // An error is about what was sent: it goes once the page changes.
  useEffect(() => setErr(null), [JSON.stringify(now)]);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), SAVED_SHOW_MS);
    return () => clearTimeout(t);
  }, [saved]);

  // A connected one's tools load as the user, in the background, so the board keeps the list for runs and scripts
  // (they can't load it themselves). Nothing on the page waits on it, and a failed load changes nothing here.
  const connected = c.status === "connected";
  useEffect(() => {
    if (connected) api.connectionTools(c.id).catch(() => {});
  }, [c.id, connected]);

  const [badge, tone] = connectionBadge(c);
  const hint = connectionHint(c);
  const again = signInLabel(c);
  const noBoards = !allBoards && picked.length === 0;
  const blocker = noBoards ? "Pick at least one board" : !name.trim() ? "Give it a name" : null;
  const note = err ?? (busy ? "" : n > 0 ? blocker ?? unsavedText(n) : saved ? "Saved." : "");
  const noteTone = err ? " err" : n > 0 ? (blocker ? " why" : " dirty") : saved ? " saved" : "";
  const footShown = dirty || !!err || saved;
  const pane = useRef<HTMLDivElement>(null);
  useKeepFocusVisible(pane, footShown);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const next = await api.updateConnection(c.id, {
        ...(name.trim() !== c.name ? { name: name.trim() } : {}),
        ais, automations, boards: allBoards ? "all" : picked,
      });
      setRenaming(false);
      show(next);
      setSaved(true);
      await onChanged(next);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const status = pageStatus(c, timeAgo);

  return (
    <div className="cx-page" ref={top}>
      {!sharedHeader && <div className="auto-phone-bar cx-bar">
        <button type="button" className="icon-btn" onClick={back} aria-label="Back to connections"><ChevronLeftIcon size={20} /></button>
        <h3>{c.name}</h3>
        <button type="button" className="icon-btn" onClick={close} aria-label="Close"><CloseIcon /></button>
      </div>}
      <div ref={pane} className="cx-body" {...(busy && { inert: "" })}>
        <div className="cx-status">
          <span className={`badge ${tone}`}>{badge}</span>
          <span className="muted small">{status}{c.url ? ` · ${c.url}` : ""}</span>
        </div>
        {hint && <div className="cx-hint" role="note"><WarnIcon size={14} aria-hidden /> <span>{hint}</span></div>}
        {renaming && (
          <label className="cx-rename">
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={80} />
            <span className="muted small">Tells two accounts of one service apart, like "Notion (work)".</span>
          </label>
        )}

        <section className="cx-section" aria-labelledby={`${ids}-ai`}>
          <h4 id={`${ids}-ai`}>Which AIs can use it</h4>
          <p className="muted small">The board keeps the sign-in. An AI that is off here never sees {c.name}'s tools.</p>
          {theirs.map((id: AiId) => {
            const why = aiOffReason(state, id);
            return (
              <label key={id} className={`cx-switch${why ? " off" : ""}`}>
                <span className="cx-switch-text">{AI_NAMES[id]}{why && <small id={`${ids}-${id}-why`}>{why}</small>}</span>
                <input type="checkbox" role="switch" className="switch" aria-label={AI_NAMES[id]} aria-describedby={why ? `${ids}-${id}-why` : undefined} checked={ais[id] && !why} disabled={!!why}
                  onChange={(e) => setAis((a) => ({ ...a, [id]: e.target.checked }))} />
              </label>
            );
          })}
          <label className="cx-switch">
            <span className="cx-switch-text">Automations<small>The board's checks on a timer, without AI</small></span>
            <input type="checkbox" role="switch" className="switch" aria-label="Automations" checked={automations} onChange={(e) => setAutomations(e.target.checked)} />
          </label>
        </section>

        <section className="cx-section" aria-labelledby={`${ids}-boards`}>
          <h4 id={`${ids}-boards`}>Which boards</h4>
          <div role="radiogroup" aria-labelledby={`${ids}-boards`}>
            <label className="cx-radio"><input type="radio" name={`${ids}-b`} checked={allBoards} onChange={() => setAllBoards(true)} /> All boards</label>
            <label className="cx-radio"><input type="radio" name={`${ids}-b`} checked={!allBoards} onChange={() => setAllBoards(false)} /> Only these boards</label>
          </div>
          {!allBoards && (
            <div className="cx-boards" role="group" aria-label="Boards">
              {state.boards.map((b) => {
                const on = picked.includes(b.slug);
                return (
                  <button key={b.slug} type="button" className={`chip cx-chip${on ? " on" : ""}`} aria-pressed={on}
                    onClick={() => setPicked((p) => (on ? p.filter((x) => x !== b.slug) : [...p, b.slug]))}>{b.name}</button>
                );
              })}
            </div>
          )}
          {noBoards && !footShown && <span className="muted small">Pick at least one board.</span>}
        </section>

        <div className="cx-warn" role="note"><WarnIcon size={14} aria-hidden /> <span>{changeWarning(name.trim() || c.name, ais, c.readOnly, theirs)}</span></div>
        {c.usedByNames.length > 0 && <span className="muted small">Used by the automation{c.usedByNames.length === 1 ? "" : "s"} {c.usedByNames.join(", ")}.</span>}

        <div className="cx-foot">
          {again && <button type="button" className="btn" disabled={signingIn} onClick={() => onSignIn(c)}>{signingIn ? "Starting…" : again}</button>}
          {c.kind === "mcp" && c.status === "connected" && <button type="button" className="btn" onClick={() => setConfirm("signout")}>Sign out</button>}
          {!renaming && <button type="button" className="btn" onClick={() => setRenaming(true)}>Rename</button>}
          <button type="button" className="btn ghost danger" onClick={() => setConfirm("remove")}>Remove</button>
        </div>
        {children}
      </div>
      {footShown && (
        <div className="bset-foot">
          <span className={`bset-foot-note${noteTone}`} role="status">{note}</span>
          <button type="button" className="btn primary" disabled={busy || !n || !!blocker} onClick={save}>{busy ? "Saving…" : "Save"}</button>
        </div>
      )}
      {ask.dialog}
      {confirm === "remove" && (
        <ConfirmDialog title={`Remove ${c.name}?`} confirmLabel="Remove" busyLabel="Removing…" onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            await api.deleteConnection(c.id, c.usedBy > 0);
            setConfirm(null);
            await onChanged(null);
          }}>
          <p>{removeText(c)}</p>
        </ConfirmDialog>
      )}
      {confirm === "signout" && (
        <ConfirmDialog title={`Sign out of ${c.name}?`} confirmLabel="Sign out" busyLabel="Signing out…" onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const next = await api.connectionSignOut(c.id);
            setConfirm(null);
            await onChanged(next);
          }}>
          <p>The board forgets this sign-in. Its switches stay as they are, and no AI or automation can use {c.name} until you sign in again.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
