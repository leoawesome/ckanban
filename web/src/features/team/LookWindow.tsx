// The Look around window of one teammate: what it should look at, what it may do, how often, when and where, and its
// recent activity. "Show all activity" groups tickets by the day of their latest update. BotRoutines.tsx has the row that opens it.
import { useEffect, useState, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "../../components/icons";
import { FormError, LoadState, useSavedFlash } from "../../components/formParts";
import { Modal } from "../../components/Modal";
import { RadioGroup } from "../desk/rows";
import { fullTime, sentTime } from "../../lib/time";
import { post, useAction } from "./botHome";
import { byDay, clockOf, EVERY, MODES, rowText, whenChoices, type Look, type LookRow, type LookSettings } from "./lookText";

const KEYS = ["instructions", "mode", "cadence", "when", "where"] as const;

export function LookWindow({ path, handle, look, home, recent, more, busy, error, save, runNow, open, onClose, children }: {
  /** The teammate's routines on the board's API. */
  path: string;
  handle: string;
  look: Look;
  /** Its home board; null: none. */
  home: { slug: string; name: string } | null;
  recent: LookRow[];
  /** There are entries older than `recent`. */
  more: boolean;
  busy: boolean;
  error: ReactNode;
  /** Resolves to true once the board has them. */
  save: (s: Partial<LookSettings>) => Promise<boolean>;
  runNow: () => void;
  /** Opens a round's ticket or chat; undefined where nothing can open it. */
  open?: (r: LookRow) => void;
  onClose: () => void;
  /** More about "Only suggest": what it reads. */
  children?: ReactNode;
}) {
  // Only what was changed here: everything else follows the board.
  const [draft, setDraft] = useState<Partial<LookSettings>>({});
  const [all, setAll] = useState(false);
  const saved = useSavedFlash(4000);
  const now: LookSettings = { ...look, ...draft };
  const changed = Object.fromEntries(KEYS.filter((k) => now[k] !== look[k]).map((k) => [k, now[k]])) as Partial<LookSettings>;
  const dirty = Object.keys(changed).length > 0;
  const set = (s: Partial<LookSettings>) => setDraft((d) => ({ ...d, ...s }));
  const chips = (label: string, key: "cadence" | "when" | "where", choices: [string, string][]) => (
    <div className="look-f">
      <p className="look-lab" aria-hidden="true">{label}</p>
      <RadioGroup label={label} className="look-chips">
        {choices.map(([v, name]) => (
          <button key={v} type="button" role="radio" aria-checked={now[key] === v} className={`chip${now[key] === v ? " on" : ""}`} onClick={() => set({ [key]: v })}>{name}</button>
        ))}
      </RadioGroup>
    </div>
  );
  const status = dirty ? "Not saved yet"
    : look.running ? "Looking around…"
    : !look.enabled ? (saved.shown ? "Saved. Switch it on to start." : "Off")
    : saved.shown ? "Saved"
    : look.next ? `Next ${sentTime(look.next).text}` : "";
  return (
    <>
      <Modal title={`Look around · @${handle}`} onClose={onClose} className="look-win" guard={dirty} guardKind="changes" focusDialog>
        <div className="look-body">
          <label className="look-f">
            <span className="look-lab">What should it look at and do?</span>
            <textarea className="tp-field" rows={4} maxLength={4000} value={now.instructions} placeholder="Empty: it looks at open tickets and the latest changes."
              onChange={(e) => set({ instructions: e.target.value })} />
          </label>
          <RadioGroup label="What it may do" className="look-cards">
            {MODES.map(([v, name, about]) => (
              <button key={v} type="button" role="radio" aria-checked={now.mode === v} className="look-card" onClick={() => set({ mode: v })}><b>{name}</b><small>{about}</small></button>
            ))}
          </RadioGroup>
          <p className="look-note" role="status">{MODES.find(([v]) => v === now.mode)?.[3]}</p>
          {chips("Every", "cadence", EVERY)}
          {chips("When", "when", whenChoices(now.cadence))}
          {chips("Where", "where", [...(home ? [["home", home.name] as [string, string]] : []), ["all", "All boards"]])}
          {look.problem && !draft.where && <p className="tp-hint bad">{look.problem}</p>}
          {now.mode === "suggest" && children}
          <section aria-label="Recent activity">
            <h4 className="look-h">Recent activity</h4>
            {recent.length ? recent.map((r, i) => <Row key={r.at + i} r={r} open={open} day />) : <p className="tp-quiet">No rounds yet.</p>}
            {(more || recent.length > 0) && <button type="button" className="btn look-all" onClick={() => setAll(true)}>Show all activity</button>}
          </section>
        </div>
        {error && <div className="look-err">{error}</div>}
        <div className="look-foot">
          <span role="status">{status}</span>
          <button type="button" className="btn" disabled={busy || dirty || !look.enabled || !!look.running || !!look.problem} onClick={runNow}>Run now</button>
          <button type="button" className="btn primary" disabled={busy || !dirty}
            onClick={() => void save(changed).then((ok) => { if (ok) { setDraft({}); saved.flash(); } })}>Save</button>
        </div>
      </Modal>
      {all && <Activity path={path} handle={handle} open={open} onClose={() => setAll(false)} />}
    </>
  );
}

function Row({ r, open, day }: { r: LookRow; open?: (r: LookRow) => void; day?: boolean }) {
  const text = rowText(r);
  const old = day && new Date(r.at).toDateString() !== new Date().toDateString();
  const inner = (
    <>
      <time dateTime={r.at} title={fullTime(r.at)}>{old ? sentTime(r.at).text.split(",")[0] : clockOf(r.at)}</time>
      <span className="look-row-n">
        <span className={r.kind === "error" || r.kind === "stuck" ? "warn" : undefined}>{r.title}</span>
        {text && <small>{text}</small>}
        {!!r.acted?.length && <small>Sent or changed: {r.acted.join("; ")}</small>}
      </span>
    </>
  );
  return open && r.ticket && r.board
    ? <button type="button" className="look-row" onClick={() => open(r)}>{inner}<ChevronRightIcon size={16} aria-hidden /></button>
    : <div className="look-row">{inner}</div>;
}

/** Keep the first page’s file end while loading older activity. */
function Activity({ path, handle, open, onClose }: { path: string; handle: string; open?: (r: LookRow) => void; onClose: () => void }) {
  const [rows, setRows] = useState<LookRow[]>();
  const [cursor, setCursor] = useState<{ before: number | null; top: number }>();
  const { run, busy, error } = useAction();
  const load = (from?: typeof cursor) => void run(async () => {
    const page = await post<{ rows: LookRow[]; before: number | null; top: number }>(path, { action: "activity", ...from });
    setRows((have) => (from ? [...(have ?? []), ...page.rows] : page.rows));
    setCursor({ before: page.before, top: page.top });
  });
  useEffect(() => load(), [path]);
  return (
    <Modal title={`Activity · @${handle}`} onClose={onClose} className="look-win look-acts" 
      lead={<button type="button" className="icon-btn" onClick={onClose} aria-label="Back to Look around"><ChevronLeftIcon size={20} /></button>} action={<></>} focusDialog>
      <div className="look-body">
        {!rows ? <LoadState error={error || null} onRetry={() => load()} rows={6} /> : (
          <>
            {!rows.length && <p className="tp-quiet">No rounds yet.</p>}
            {byDay(rows).map((d) => (
              <section key={d.day} aria-label={d.day}>
                <h4 className="look-day">{d.day}</h4>
                {d.rows.map((r, i) => <Row key={r.at + i} r={r} open={open} />)}
              </section>
            ))}
            <FormError>{error}</FormError>
            {cursor && cursor.before !== null && <button type="button" className="btn look-all" disabled={busy} onClick={() => load(cursor)}>{busy ? "Loading…" : "Load older"}</button>}
          </>
        )}
      </div>
    </Modal>
  );
}
