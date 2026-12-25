// Before and after the ticket: joining, waiting, and the page that says it is over. None of them knows the ticket.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Logo } from "../../components/icons";
import { asSentence } from "../share/shareText";
import { NAME_MAX, nameProblem } from "./pageText";

/** live: its words are read out when they appear. */
export function DoorCard({ title, live, icon, children }: { title: string; live?: boolean; icon?: ReactNode; children: ReactNode }) {
  return (
    <main className="door">
      <div className="door-card" role={live ? "status" : undefined}>
        <span className="door-brand"><Logo size={24} /> <b>ckanban</b></span>
        {icon}
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

export const LoadingScreen = () => <main className="door" aria-busy="true"><span className="spinner" role="status" aria-label="Loading" /></main>;

export function JoinScreen({ owner, name: before = "", again, onJoin, onFail, onCancel }: {
  owner: string;
  /** Changing a name that is waiting already. */
  name?: string;
  /** They weren't let in and may ask once more. */
  again?: boolean;
  onJoin: (name: string) => Promise<void>;
  /** True: the page shows something else now. */
  onFail: (e: unknown) => boolean;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(before);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const say = (m: string) => { setError(m); field.current?.focus(); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const wrong = nameProblem(name, owner);
    if (wrong) return say(wrong);
    setBusy(true);
    try {
      await onJoin(name.trim());
    } catch (x) {
      if (!onFail(x)) { setBusy(false); say(asSentence((x as Error).message)); }
    }
  };
  return (
    <DoorCard title={again ? `${owner} didn't let you in` : onCancel ? "Change your name" : `${owner} invites you to work on a ticket together`}>
      {again && <p>Perhaps {owner} didn't know who you are. Check your name and ask once more.</p>}
      <form className="door-form" onSubmit={submit} noValidate>
        <label className="field"><span className="field-label">Your name</span>
          <input ref={field} value={name} onChange={(e) => { setName(e.target.value); setError(null); }} maxLength={NAME_MAX} autoComplete="given-name" autoFocus={!!onCancel}
            enterKeyHint="go" aria-invalid={!!error || undefined} aria-describedby={error ? "door-error" : "door-help"} />
        </label>
        {error ? <p className="form-error" id="door-error" role="alert">{error}</p>
          : <p className="door-help" id="door-help">{owner} sees it and lets you in. Everyone on the ticket sees who wrote what.</p>}
        <button type="submit" className="btn primary" aria-busy={busy} disabled={busy}>{busy ? "Asking…" : again ? "Ask again" : onCancel ? "Save" : "Ask to join"}</button>
        {onCancel && <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Cancel</button>}
      </form>
    </DoorCard>
  );
}

export function WaitingScreen({ owner, name, onRename }: { owner: string; name: string; onRename: () => void }) {
  return (
    <DoorCard title={`Waiting for ${owner} to let you in`} live icon={<span className="spinner" aria-hidden />}>
      <p>{owner} has an alert with your name, {name}. Keep this page open: the ticket opens by itself.</p>
      <button type="button" className="btn ghost" onClick={onRename}>Change your name</button>
    </DoorCard>
  );
}

export function EndedScreen({ title, text }: { title: string; text: string }) {
  const head = useRef<HTMLDivElement>(null);
  // It replaces the whole ticket: the keyboard and a screen reader start here.
  useEffect(() => head.current?.focus({ preventScroll: true }), []);
  return <div ref={head} tabIndex={-1} className="door-focus"><DoorCard title={title} live><p>{text}</p></DoorCard></div>;
}
