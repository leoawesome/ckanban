// The feature's status at the top of its main ticket's Tasks tab (the family's top ticket), above the task list:
// "N of M done" with the plan's Pause and a thin bar, then one block each for Waiting on you, Broken / Paused (each
// failed or paused task says why, with one button to move it on: Try again, Resume; the Paused tasks also show in the
// drawer's "Where we are" panel, PausedSteps), Sub-features and Next. What runs now is in the list below. Goal, what is
// done, groups, pull requests, the plan's check-ins and "Add a note" sit behind "More". Counts, test results and pull requests come from the board; goal, done,
// broken, waiting on you and next step from Claude's update_status. The chat lists what waits on the user in its
// "N waiting on you" button (TaskSheet.tsx).
import { useDeskName } from "./DeskName";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { api, NotStarted, type FeatureStatus, type Ticket } from "../../lib/api";
import { familyState, featureRows, isFeature, STATE_WORDS, shownState, type FamilyState } from "../family/family";
import { CHECK_INS, PlanActions, planDone, PlanFinished, planHeld, PlanState, PlanStuck } from "../family/PlanPanel";
import { checkInsText } from "../family/planText";
import { InfoIcon } from "../../components/icons";
import { pausedLine } from "../usage/limitText";
import { HandoffButtons, useHandoffInfo } from "../usage/HandoffButtons";
import { taskProgress } from "./tasksText";
import { ticketParts } from "../board/ticketLinks";
import { TicketText } from "../../components/TicketText";
import { sendStatus } from "./startOnce";
import { toast } from "../../components/toast";
import { timeAgo } from "../../lib/time";
import { hashFor } from "../../app/hash";

/** Saved changes shown before "and N more" (as CHANGES_SHOWN in src/board/feature.ts). */
const CHANGES_SHOWN = 30;

const NONE: ReadonlySet<string> = new Set();

/** An answer for one ticket (key: board and ticket). asked: which question it answers, counted up. */
interface Answer { key: string; asked: number; status: FeatureStatus; repaired: ReadonlySet<string> }

/** The last status of each feature, while this page is open: the chat and the Tasks tab share it, and a second open
 *  starts finished. The newest ANSWERS features only. */
const answers = new Map<string, Answer>();
const ANSWERS = 50;
let questions = 0;
const watchers = new Set<() => void>();
const watch = (f: () => void) => {
  watchers.add(f);
  return () => void watchers.delete(f);
};
function keepAnswer(a: Answer) {
  // The answer to an older question can come after a newer one's.
  if ((answers.get(a.key)?.asked ?? 0) > a.asked) return;
  answers.delete(a.key);
  answers.set(a.key, a);
  if (answers.size > ANSWERS) answers.delete(answers.keys().next().value!);
  watchers.forEach((f) => f());
}

/**
 * The feature status when ticket is a feature's top ticket (its main chat), reloaded as the family changes. repaired:
 * tests that found a problem the board no longer lists as broken. Only those that already had it when this answer was
 * asked for: one found since isn't in it yet. status is the newest one any part of this page got for the ticket (null:
 * none yet); loaded says that this caller's own question was answered, or failed.
 */
export function useFeatureStatus(slug: string, ticket: Ticket, tickets: Ticket[]): { status: FeatureStatus | null; repaired: ReadonlySet<string>; reload: () => void; loaded: boolean } {
  // Its own feature: a sub-feature has its own status (its parent's shows it as one line).
  const rows = useMemo(() => featureRows(tickets, ticket.id), [tickets, ticket.id]);
  const main = rows[0]?.ticket.id === ticket.id && isFeature(tickets, ticket);
  const key = rows.map((r) => `${r.ticket.id}:${r.ticket.status}:${r.ticket.outcome}:${r.ticket.verdict ?? ""}:${(r.ticket.prs ?? []).map((p) => p.state).join(",")}:${r.ticket.running ? 1 : 0}`).join("|");
  const at = `${slug}/${ticket.id}`;
  const answer = useSyncExternalStore(watch, () => answers.get(at));
  // The ticket whose status answered (or failed) at least once: its notes join the chat's first paint.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!main) return;
    let live = true;
    const id = ticket.id, asked = ++questions;
    const problems = rows.filter((r) => familyState(r.ticket) === "problem").map((r) => r.ticket.id);
    api.featureStatus(slug, id).then((s) => {
      if (!live) return;
      const broken = new Set(s.facts.broken.map((b) => b.id));
      keepAnswer({ key: at, asked, status: s, repaired: new Set(problems.filter((p) => !broken.has(p))) });
      setLoadedFor(id);
    }, () => live && setLoadedFor(id));
    return () => {
      live = false;
    };
  }, [slug, ticket.id, main, ticket.statusAt, key, n]);
  const known = main ? answer : undefined;
  return { status: known?.status ?? null, repaired: known?.repaired ?? NONE, reload: () => setN((x) => x + 1), loaded: !main || loadedFor === ticket.id };
}

const Pill = ({ tone, children }: { tone: "ok" | "run" | "bad" | "you"; children: React.ReactNode }) => <span className={`ws-pill ${tone}`}>{children}</span>;

const n = (c: Record<string, number>, ...keys: string[]) => keys.reduce((s, k) => s + (c[k] ?? 0), 0);

/** "4 of 6 done, 1 working, 1 waiting" */
function countText(c: Record<string, number>, total: number): string {
  const parts = [`${n(c, "done", "passed", "problem")} of ${total} done`];
  for (const [k, w] of [["working", "working"], ["waiting", "waiting"], ["needs_you", "need you"], ["in_review", "in review"], ["failed", "failed"], ["paused", "paused"]] as const) {
    if (c[k]) parts.push(`${c[k]} ${w}`);
  }
  return parts.join(", ");
}

/** Where the words come from, behind the info icon (it used to be two grey lines under the box). */
export const STATUS_SOURCE = `Counts, tests, pull requests and saved changes come from the board; the summary, decisions and next step are written by your teammate. ` +
  "\"Add a note\" adds what happened outside the board.";

/** Long text folded to `lines` lines (2 by default) with "Show all" / "Show less"; short text gets no button. */
function Clamped({ children, lines, className }: { children: React.ReactNode; lines?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setLong(el.scrollHeight > el.clientHeight + 1);
  });
  return (
    <>
      <div ref={ref} className={`ws-clamp${open ? " open" : ""}${className ? ` ${className}` : ""}`}
        style={lines ? { WebkitLineClamp: lines } : undefined}>{children}</div>
      {(long || open) && <button className="ws-act ws-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button>}
    </>
  );
}

/** Claude's saved text with each known ticket id shown as that ticket's title, a link that opens it. A real link (an
 *  <a>), not a <button>: a button is always laid out as one unbreakable box, so a long title broke the sentence apart. */
function Linked({ slug, text, titles, onOpen }: { slug: string; text: string; titles: ReadonlyMap<string, string>; onOpen: (id: string) => void }) {
  const open = (e: MouseEvent, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onOpen(id);
  };
  return <>{ticketParts(text, titles).map((p, i) => "id" in p
    ? <a key={i} className="link-btn ws-link ws-inline" href={hashFor(slug, p.id)} title={p.id}
        onClick={(e) => open(e, p.id)}>{p.title}</a>
    : <span key={i}>{p.text}</span>)}</>;
}

/** One failed or paused task as its own block: its title, why (folded when long), then the button that moves it on. */
function StepLine({ title, why, action, more, onOpen }: {
  title: string; why?: string; action?: { label: string; run: () => Promise<unknown> };
  /** More buttons after the action, in the same row (a paused task's "On Codex"). */
  more?: React.ReactNode; onOpen: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await action!.run();
    } catch (e) {
      // Not now in the daemon's start box: a quiet cancel.
      if (!(e instanceof NotStarted)) toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ws-step">
      <button className="link-btn ws-link" onClick={onOpen}>{title}</button>
      {why && <Clamped lines={3} className="ws-why">{why}</Clamped>}
      {action && !more && <button className="btn small ws-step-btn" disabled={busy} onClick={() => void go()}>{action.label}</button>}
      {action && more && (
        <div className="ws-step-btns">
          <button className="btn small ws-step-btn" disabled={busy} onClick={() => void go()}>{action.label}</button>
          {more}
        </div>
      )}
    </div>
  );
}

/** A paused task's "On Codex", "On Gemini": hand it to another AI (none when no other AI is set up). */
function PausedHandoff({ slug, id, resumeAt, after }: { slug: string; id: string; resumeAt: string | null; after: () => void }) {
  const info = useHandoffInfo(slug, id, true, resumeAt ?? "");
  return <HandoffButtons slug={slug} ticketId={id} info={info} short small onError={(m) => toast(m, { tone: "error" })} onDone={after} />;
}

/** The feature's tasks paused at a limit, each with Resume and "On Codex", "On Gemini": in the Tasks tab's Paused row
 *  and in the drawer's "Where we are" panel (DrawerParts.tsx). */
export function PausedSteps({ slug, paused, onChanged, onOpenTicket }: {
  slug: string; paused: NonNullable<FeatureStatus["facts"]["paused"]>; onChanged: () => void; onOpenTicket: (id: string) => void;
}) {
  return (
    <div className="ws-lines">
      {paused.map((p) => (
        <StepLine key={p.id} title={p.title} why={pausedLine(p)} onOpen={() => onOpenTicket(p.id)}
          action={{ label: "Resume", run: () => api.limitContinue(slug, p.id).then(onChanged) }}
          more={<PausedHandoff slug={slug} id={p.id} resumeAt={p.resumeAt} after={onChanged} />} />
      ))}
    </div>
  );
}

/** The plan of a ticket that runs tasks: what its buttons and lines need. */
export interface BlockPlan { tasks: Ticket[]; onError: (m: string) => void; onMarkDone?: () => void; onAddMore: () => void }

export function StatusBlock({ slug, ticket, tickets, status, plan, onChanged, onOpenTicket }: {
  plan?: BlockPlan;
  slug: string; ticket: Ticket; tickets: Ticket[]; status: FeatureStatus; onChanged: () => void; onOpenTicket: (id: string) => void;
}) {
  const { Who } = useDeskName();
  const [more, setMore] = useState(false);
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { saved, facts: f } = status;
  const updated = saved?.updatedAt ?? ticket.statusAt ?? null;
  const save = async () => {
    if (!note.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await api.addStatusNote(slug, ticket.id, note);
      setNote("");
      setNoting(false);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const source = saved?.claudeAt ? STATUS_SOURCE : `${Who} fills in the goal, what is done and the next step as the work goes on. ${STATUS_SOURCE}`;
  const { done, total } = taskProgress(f);
  const pct = total ? Math.round((done / total) * 100) : 0;

  const finished = !!plan && planDone(plan.tasks).finished;
  const going = !!plan && !finished;
  // Paused or stuck: its two buttons sit under the bar, one button sits on the count's line.
  const held = going && planHeld(ticket.plan ?? null);

  const doneGroups = f.groups.filter((g) => g.settled && g.total);
  const looseDone = n(f.loose.counts, "done", "passed", "problem");
  const running = f.groups.filter((g) => !g.settled && g.total);
  const looseActive = n(f.loose.counts, "working", "waiting", "needs_you", "in_review", "paused");
  const roundOf = (id: string) => f.rounds.find((r) => r.id === id);
  // Ticket ids in Claude's saved text show as the ticket's title (only tickets on this board).
  const titles = useMemo(() => new Map(tickets.map((t) => [t.id, t.title])), [tickets]);
  const linked = (text: string) => <Linked slug={slug} text={text} titles={titles} onOpen={onOpenTicket} />;
  const link = (id: string, title: string) => <button key={id} className="link-btn ws-link" onClick={() => onOpenTicket(id)}>{title}</button>;
  const after = () => onChanged();
  // Shown: what moves the work on, one line each. The rest sits behind "More".
  // attn: a data-attn mark "See what Claude needs" finds and flashes (TicketDrawer's goTo).
  const rows: { label: string; aside?: string; tone?: "you" | "bad"; attn?: string; body: React.ReactNode }[] = [];
  const extra: { label: string; body: React.ReactNode }[] = [];
  if (f.needsYou.length || saved?.waiting) {
    rows.push({
      label: "Waiting on you", tone: "you", attn: "waiting", body: <>
        {saved?.waiting ? linked(saved.waiting) : <span className="ws-titles">{f.needsYou.map((b, i) => <span key={b.id}>{i > 0 && ", "}{link(b.id, b.title)}</span>)}</span>}
      </>,
    });
  }
  if (f.broken.length || saved?.broken) {
    rows.push({
      label: "Broken", tone: "bad", body: <div className="ws-lines">
        {f.broken.map((b) => (
          <StepLine key={b.id} title={b.title} onOpen={() => onOpenTicket(b.id)}
            why={b.reason ?? (b.state === "problem" ? "Found a problem" : undefined)}
            action={b.state === "failed" ? { label: "Try again", run: () => sendStatus(slug, { id: b.id, status: tickets.find((t) => t.id === b.id)?.status }, "ready").then(after) } : undefined} />
        ))}
        {saved?.broken && <div className="ws-note"><Clamped lines={4}>{linked(saved.broken)}</Clamped></div>}
      </div>,
    });
  }
  if (f.paused?.length) rows.push({ label: "Paused", body: <PausedSteps slug={slug} paused={f.paused} onChanged={onChanged} onOpenTicket={onOpenTicket} /> });
  // Each sub-feature in one line: its own state (a stopped one says so, once its ticket is loaded) and its status's next step (its tasks are its own).
  if (f.subFeatures?.length) {
    rows.push({
      label: "Sub-features", body: <div className="ws-lines">
        {f.subFeatures.map((s) => (
          <span key={s.id}>{link(s.id, s.title)} · {s.state in STATE_WORDS ? shownState(s.state as FamilyState, tickets.find((t) => t.id === s.id)) : s.state}{s.headline ? ` · ${s.headline}` : ""}</span>
        ))}
      </div>,
    });
  }
  const ago = updated ? `updated ${timeAgo(updated)}` : undefined;
  if (saved?.next) rows.push({ label: "Next", aside: ago, body: <Clamped>{linked(saved.next)}</Clamped> });
  if (saved?.goal) extra.push({ label: "Goal", body: linked(saved.goal) });
  if (doneGroups.length || looseDone || saved?.done) {
    extra.push({
      label: "Done", body: <Clamped>
        {doneGroups.map((g) => {
          const r = roundOf(g.id);
          return <Pill key={g.id} tone="ok">{g.title}{r ? `: ${r.passed} passed${r.problem ? `, ${r.problem} problem` : ""}` : ` · ${g.total}`}</Pill>;
        })}
        {looseDone > 0 && <Pill tone="ok">{looseDone} done</Pill>}
        {saved?.done && linked(saved.done)}
      </Clamped>,
    });
  }
  if (running.length || looseActive) {
    extra.push({
      label: "Running", body: <div className="ws-lines">
        {running.map((g) => {
          const r = roundOf(g.id);
          return <span key={g.id}><Pill tone="run">{g.title}</Pill>{countText(g.counts, g.total)}{r && (r.passed || r.problem) ? ` (${r.passed} passed, ${r.problem} found a problem)` : ""}.</span>;
        })}
        {looseActive > 0 && <span><Pill tone="run">Other tickets</Pill>{countText(f.loose.counts, f.loose.total)}.</span>}
      </div>,
    });
  }
  if (f.prs.length) {
    extra.push({
      label: "Pull requests", body: <div className="ws-lines">
        {f.prs.map((p) => (
          <span key={p.url}>
            <a href={p.url} target="_blank" rel="noreferrer"><b>{p.number ? `#${p.number}` : "PR"}</b></a> {p.ticketTitle} · {p.state === "unknown" ? "state not known yet" : p.state === "open" ? "open" : p.state}{p.note ? ` · ${p.note}` : ""}
          </span>
        ))}
      </div>,
    });
  }
  const changes = f.changes;
  if (changes?.items.length) {
    const shown = changes.items.slice(0, CHANGES_SHOWN);
    const more = changes.items.length - shown.length;
    extra.push({
      label: changes.kind === "history" ? "Saved changes" : "Files changed", body: <Clamped>
        <span className="muted small">{changes.kind === "history" ? "Newest first; undo in this order." : "In your folder."}</span>
        <div className="ws-lines">
          {shown.map((c, i) => <span key={`${c.id ?? ""}${i}`}>{c.id && <code>{c.id}</code>} {c.text}</span>)}
          {more > 0 && <span className="muted">…and {more} more{changes.file ? ` (full list in ${changes.file})` : ""}</span>}
        </div>
      </Clamped>,
    });
  }
  // The check-ins, and the time the status was updated when no Next carries it.
  const facts = [!saved?.next && ago, going && ticket.plan && checkInsText(ticket.plan.wakeups)].filter(Boolean).join(" · ");
  return (
    <section className="tasks-status" aria-label="Progress">
      <div className="tstat-head">
        <b>{done} of {total} done</b>
        <span className="ws-info" title={source} aria-label={source} role="img"><InfoIcon size={12} /></span>
        {going && ticket.plan?.state !== "running" && <PlanState plan={ticket.plan ?? null} />}
        {going && !held && <span className="tstat-act"><PlanActions slug={slug} ticket={ticket} onError={plan.onError} /></span>}
      </div>
      <div className="tstat-bar" role="progressbar" aria-label="Tasks done" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}><i style={{ width: `${pct}%` }} /></div>
      {plan && (finished || held) && (
        <div className="plan-panel">
          {finished ? <PlanFinished ticket={ticket} onMarkDone={plan.onMarkDone} onAddMore={plan.onAddMore} /> : (
            <>
              <PlanStuck plan={ticket.plan ?? null} tasks={plan.tasks} onOpenTicket={onOpenTicket} />
              <div className="plan-actions"><PlanActions slug={slug} ticket={ticket} onError={plan.onError} /></div>
            </>
          )}
        </div>
      )}
      {rows.map((r) => (
        <div key={r.label} className={`tstat-row${r.tone ? ` ${r.tone}` : ""}`} data-attn={r.attn}><div className="tstat-k">{r.label}{r.aside && <span className="tstat-aside">{r.aside}</span>}</div><div className="tstat-v">{r.body}</div></div>
      ))}
      {more && extra.map((r) => (
        <div key={r.label} className="tstat-row"><div className="tstat-k">{r.label}</div><div className="tstat-v">{r.body}</div></div>
      ))}
      {more && facts && <p className="muted small tstat-facts" title={going ? CHECK_INS : undefined}>{facts}</p>}
      {more && (noting ? (
        <div className="ws-note-form">
          <textarea autoFocus value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="What happened outside the board, e.g. a decision made on Slack"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
              if (e.key === "Escape") setNoting(false);
            }} />
          <div className="ws-note-actions">
            <span className="muted small">{Who} gets it at its next turn; nothing starts now.</span>
            <button className="btn small" onClick={() => setNoting(false)}>Cancel</button>
            <button className="btn small primary" disabled={busy || !note.trim()} onClick={() => void save()}>Save note</button>
          </div>
          {err && <div className="form-error">{err}</div>}
        </div>
      ) : <button className="ws-act tstat-note" onClick={() => setNoting(true)}>Add a note</button>)}
      <button className="ws-act tstat-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Less" : "More"}</button>
    </section>
  );
}

/** A note the user added, in the chat's timeline. */
export function StatusNoteView({ text }: { text: string }) {
  return <div className="status-note">You added a note: <TicketText text={text} /></div>;
}
