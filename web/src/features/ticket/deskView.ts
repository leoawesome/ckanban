// What a ticket's desk says, on the strip, the card, the message box and the sheets: the words, the face's state and the
// progress edge, from the server's `desk` block (contracts/api.md "The desk"), the run's plan and what only the open
// chat knows. Pure (no React, no fetching), so every state is tested (deskView.test.ts).
import type { OwnerNames } from "../../hooks/botNames";
import type { Desk, DeskOption, DeskOptions } from "../../lib/api/types/desk";
import { ASKED_IN_WORDS } from "../board/attentionGoal";
import type { DeskState, EdgeKind } from "../desk/desk";
import { planLive, progressLine, type PlanLike } from "../board/runPlan";
import { canResume } from "./deskLock";
import { failedLine } from "../../lib/failedLine";
import { clockTime } from "../usage/limitText";

/** The ticket fields read here. */
export interface DeskTicket {
  status: string;
  desk?: Desk;
  huddleLine?: { working: number } | null;
  running?: boolean;
  outcome?: string | null;
  error?: string | null;
  teammate?: string | null;
  runPlan?: PlanLike | null;
  runStartedAt?: string | null;
  runEndedAt?: string | null;
  stalled?: { minutes?: number } | null;
  changeSize?: { files: number } | null;
  attention?: { kind: string; label: string } | null;
  limit?: { resetAt?: string; auto: boolean; capped?: boolean } | null;
}

/** "16:00", with the date when it is a day or more away; "" when nobody knows. */
export const at = (iso: string | null | undefined, now = Date.now()): string => (iso && Number.isFinite(Date.parse(iso)) ? clockTime(iso, now) : "");
function till(iso: string | null | undefined, now: number) {
  const time = at(iso, now);
  return time ? ` till ${time}` : "";
}

/** "5 min", "1 h 5 min"; "" under a minute or for a bad time. */
export function spent(from: string | null | undefined, to: number): string {
  const m = from ? Math.floor((to - Date.parse(from)) / 60_000) : NaN;
  if (!Number.isFinite(m) || m < 1) return "";
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** "Fix the page number" → "fix the page number"; "API docs" stays. */
const midSentence = (s: string) => (/^[A-Z][a-z' ]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const STEP_MAX = 60;
const cut = (s: string, n = STEP_MAX) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Who sits at the desk: the server's word, else the ticket's teammate, else nobody. */
export const deskWho = (t: DeskTicket, ai: string): string => t.desk?.state === "empty" ? "" : t.desk?.who || t.teammate || "";

/** The strip's one action, by what it does. */
export type DeskAct = "call" | "carry" | "add" | "pick" | "answer" | "look" | "signin" | null;

export interface DeskView {
  /** The handle; null: an empty seat. */
  who: string | null;
  /** Its name isn't known yet: the words say "the teammate". */
  unnamed?: true;
  state: DeskState;
  title: string;
  sub: string | null;
  edge: { steps: number; done: number; kind: EdgeKind };
  act: DeskAct;
  /** A colleague waits, not the teammate. */
  person?: true;
  /** "pick": the one-tap teammate. */
  likely?: DeskOption | null;
  /** The warning under the strip. */
  warn?: string | null;
  /** It only says again what the ticket's header line says ("Needs your answer"), see stripRepeats. */
  echo?: boolean;
}

/** What only the open ticket knows. */
export interface DeskSeen {
  handle?: OwnerNames;
  phone: boolean;
  now: number;
  /** Null while loading (and where nobody asked). */
  options?: DeskOptions | null;
  /** What the chat waits for: "2 questions for you"; its button. */
  need?: { detail: string } | null;
  /** The open meeting: how far it is, or when it starts. */
  meeting?: { done: number; total: number; waitUntil?: string | null } | null;
  /** The last meeting's things to fix that nobody answered yet. */
  found?: number | null;
}

/** The plan as the edge shows it: steps not dropped, and how many are done. */
export function deskSteps(t: DeskTicket, working: boolean): { steps: number; done: number; now: number; text: string } {
  // A chat reply after the work is done isn't "step 7 of 7": the server then names no step.
  if (working && t.desk && !t.desk.step) return { steps: 0, done: 0, now: 0, text: "" };
  const line = progressLine(t.runPlan, !!t.runPlan && planLive(t, t.runPlan, working) || !!t.desk?.step);
  return line ? { steps: line.total, done: line.done, now: line.step, text: line.live && line.done < line.total ? line.text : "" } : { steps: 0, done: 0, now: 0, text: "" };
}

/** Others at the board who can work now, or will once their credit is back. */
const others = (o: DeskOptions) => o.options.filter((x) => x.canWork || x.restsTill);
export const someoneCan = (o: DeskOptions | null | undefined): boolean => !!o?.options.some((x) => x.canWork);
/** Nobody at all can carry on: whoever sits here rests and so does everyone else (and there is someone else). */
export const allRest = (o: DeskOptions | null | undefined): boolean => !!o && others(o).length > 0 && !someoneCan(o);
/** Nobody else could ever sit here: one teammate, or the other AIs aren't signed in. */
export const onlyOne = (o: DeskOptions | null | undefined): boolean => !!o && others(o).length === 0;

/** "@codex is back first, at 15:30.": the first back, when it isn't who sits here. */
export function backFirst(o: DeskOptions | null | undefined, who: string, now: number, handle = (id: string) => id): string | null {
  const first = o?.resting.find((r) => r.restsTill);
  if (!first || !at(first.restsTill, now) || first.who.includes(who)) return null;
  return `@${handle(first.who[0])} is back first, at ${at(first.restsTill, now)}.`;
}

/** "This ticket used your Chrome. @codex can't, so those steps wait for you or get skipped." Null when nothing is lost. */
export function losesLine(o: DeskOption | null | undefined, handle = (id: string) => id): string | null {
  if (!o?.loses.length) return null;
  const chrome = o.loses.includes("chrome"), conn = o.loses.includes("connections");
  const what = chrome && conn ? "your Chrome and your Connections" : chrome ? "your Chrome" : "your Connections";
  return `This ticket used ${what}. @${handle(o.who)} can't, so those steps wait for you or get skipped.`;
}

/** Amber states other than a plain question: what happened, then what it waits for. */
function needWords(at: string, t: DeskTicket, need: DeskSeen["need"]): { title: string; sub: string; echo?: boolean } {
  const a = t.attention;
  // A colleague's message on a shared ticket: its buttons are in the chat.
  if (a?.kind === "share") return { title: a.label, sub: `A message for ${at === "The teammate" ? "the teammate" : at}`, echo: true };
  if (need) return { title: `${at} needs your answer`, sub: need.detail, echo: true };
  if (a?.kind === "failed" || t.outcome === "failed") return { title: `${at} got stuck`, sub: cut(failedLine(t.error), 80) || "The last try stopped with a problem" };
  // The header line shows the attention's own label: a sub that is that label only repeats it.
  if (a?.kind === "proposal") return { title: `${at} has a proposal for you`, sub: a.label, echo: true };
  if (a?.kind === "reply") return { title: `${at} answered`, sub: "Read it and say what's next", echo: true };
  if (a?.kind === "blocked" && a.label !== "Blocked") return { title: `${at} can't go on`, sub: a.label, echo: true };
  return { title: `${at} needs your answer`, sub: a && !ASKED_IN_WORDS.has(a.label) && a.label !== "Blocked" ? a.label : "It asked you something", echo: true };
}

/** The strip on top of the open ticket. `ai`: the ticket's AI, for an old server without a desk block. */
export function deskView(t: DeskTicket, ai: string, seen: DeskSeen): DeskView {
  const { phone, now, options: o, meeting: m } = seen;
  const d: Desk = t.desk ?? { who: t.teammate ?? "", state: t.running ? "working" : "idle" };
  const owner = deskWho(t, ai);
  const who = seen.handle?.(owner) ?? owner;
  const unnamed = !!seen.handle?.waiting?.(owner);
  const name = unnamed ? "The teammate" : `@${who}`;
  const working = d.state === "working";
  const s = deskSteps(t, working);
  const edge = (kind: EdgeKind) => ({ steps: s.steps, done: s.done, kind });
  const view = (state: DeskState, title: string, sub: string | null, kind: EdgeKind, act: DeskAct): DeskView => ({ who, ...(unnamed && { unnamed }), state, title, sub, edge: edge(kind), act });
  const back = at(d.restsTill, now);

  if (d.state === "empty") return { who: null, state: "plain", title: "Nobody sits here yet", sub: "Sign in to use this agent", edge: edge("idle"), act: "signin" };
  if (!owner) return { who: null, state: "plain", title: "Nobody sits here yet", sub: "Choose a teammate", edge: edge("idle"), act: "carry" };
  if (working) {
    const time = spent(d.since ?? t.runStartedAt, now);
    const quiet = t.stalled?.minutes ? `Nothing new for ${t.stalled.minutes} min` : "";
    const step = s.steps ? `Step ${s.now} of ${s.steps}${!phone && s.text ? `, ${midSentence(cut(s.text))}` : ""}` : "";
    const sub = quiet || (step ? `${step}${time ? `${phone || !s.text ? "," : "."} ${time}` : ""}` : time ? `Working for ${time}` : "Reading the ticket");
    return view("working", `${name} is working`, sub, "working", m ? "look" : "call");
  }
  if (seen.need && d.state !== "rest" && d.state !== "pick") return { ...view("needs", `${name} needs your answer`, seen.need.detail, "needs", "answer"), echo: true };
  // A meeting the ticket waits for; the one who sits here may rest meanwhile.
  if (m && (d.state === "meeting" || d.state === "idle" || d.state === "done" || d.state === "rest")) {
    const resting = d.state === "rest" || d.byItself != null;
    const far = m.waitUntil ? (at(m.waitUntil, now) ? `starts at ${at(m.waitUntil, now)}` : "waits for credit") : `${m.done} of ${m.total} done`;
    return view(resting ? "resting" : "meeting", resting ? `${name} is resting` : phone ? `${name} waits` : `${name} waits for the meeting`,
      resting ? `Meeting: ${far}${back ? ` · Credit at ${back}` : ""}` : m.waitUntil ? `The meeting ${far}` : far, resting ? "resting" : "waiting", "look");
  }
  if (d.state === "meeting" && !seen.found) {
    const progress = d.meeting?.total ? `${d.meeting.done} of ${d.meeting.total} done` : null;
    if (d.byItself != null) return view("resting", `${name} is resting`, [back && `Credit at ${back}`, progress].filter(Boolean).join(" · "), "resting", null);
    return view("meeting", `${name} waits for the meeting`, progress, "waiting", null);
  }
  if (d.state === "rest" || d.state === "pick") {
    const picks = d.state === "pick";
    if (allRest(o)) {
      const first = backFirst(o, owner, now, seen.handle);
      const own = !back ? `${name} waits for credit` : picks ? `${name} rests${till(d.restsTill, now)}` : phone ? `${name} carries on${back && ` at ${back}`}` : `${name} carries on by itself${back && ` at ${back}`}`;
      return { ...view(picks ? "choose" : "resting", "Everyone is resting", phone ? own : `${own}.${first ? ` ${first}` : ""}`, picks ? "needs" : "resting", null) };
    }
    if (!picks) {
      const act: DeskAct = !o ? null : onlyOne(o) ? "add" : "carry";
      return view("resting", `${name} is resting`, back ? `Carries on by itself at ${back}` : "Carries on by itself when its credit is back", "resting", act);
    }
    const why = t.limit?.capped ? " and already came back 3 times today" : "";
    const likely = o?.options.find((x) => x.who === o.likely) ?? null;
    return { ...view("choose", onlyOne(o) ? `${name} is resting` : "Who carries on?", `${name} rests${till(d.restsTill, now)}${phone ? "" : why}`, "needs", onlyOne(o) ? "add" : "pick"), likely, warn: losesLine(likely, seen.handle) };
  }
  if (seen.found && d.state !== "need") return view("needs", `${name} needs your answer`, `The meeting found ${seen.found} ${seen.found === 1 ? "thing" : "things"}`, "needs", "answer");
  if (d.state === "back") return view("needs", `${name} needs your answer`, "The meeting asks you something", "needs", "answer");
  if (d.state === "need") {
    const w = needWords(name, t, null);
    return { ...view("needs", w.title, w.sub, "needs", "answer"), ...(w.echo && { echo: true }), ...(t.attention?.kind === "share" && { person: true }) };
  }
  if (canResume(t)) return view("plain", "Paused", "Waiting for you to resume.", "idle", "call");
  if (d.state === "done") {
    const time = spent(t.runStartedAt, t.runEndedAt ? Date.parse(t.runEndedAt) : NaN);
    const steps = s.steps ? `${s.done} of ${s.steps} steps` : "";
    return view("done", `${name} finished`, steps ? `${steps}${time ? ` in ${time}` : ""}` : time ? `In ${time}` : t.status === "done" ? "This ticket is done" : "Ready for you to check", "idle", t.status === "done" ? null : "call");
  }
  return view("plain", t.status === "backlog" ? `${name} starts here` : `${name} sits here`, idleWords(t, s), "idle", t.status === "backlog" ? null : "call");
}

function idleWords(t: DeskTicket, s: { steps: number; done: number }): string {
  if (t.status === "backlog") return "Not started yet";
  if (t.status === "ready") return "Starts as soon as it can";
  if (t.outcome === "stopped") return s.steps ? `Stopped, ${s.done} of ${s.steps} steps done` : "Stopped";
  if (s.steps && s.done < s.steps) return `${s.done} of ${s.steps} steps done`;
  return t.status === "planning" ? "Talk the ticket through below" : "Waits for your next message";
}

/**
 * The open ticket leaves out a strip that only repeats its header line ("@claude · Needs your answer"; the answer box
 * says it waits too), so the chat keeps the room. A strip with a button, a warning or people in it stays, and so does
 * anything the header doesn't say: a failure's reason, a meeting's findings. Working and finished never come here:
 * outside the phone's title sheet the strip only shows when the user must act (TicketDesk.tsx).
 */
export function stripRepeats(v: DeskView, extra: { button: boolean; people: boolean }): boolean {
  return !!v.echo && !v.warn && !extra.button && !extra.people;
}

/** Labels that add nothing to "Needs your answer". */
const PLAIN_ASK = /^(Answer |Blocked$|Reply)/;

/** A board card's desk line: a small face, one word, a note, the thin edge. Null: no line (a plain backlog idea). */
export interface CardDesk { who: string | null; state: DeskState; word: string; note: string; warn: boolean; pick: boolean; edge: DeskView["edge"] | null }

/** `works`: the tasks of a main ticket work while its own run doesn't. `tasks`: a main ticket's tasks done of all. */
export function cardDesk(t: DeskTicket, ai: string, o: { now: number; works?: string | null; tasks?: { done: number; total: number } | null }): CardDesk {
  const { now } = o;
  const d: Desk = t.desk ?? { who: t.teammate ?? "", state: t.running ? "working" : t.status === "done" ? "done" : "idle" };
  const who = deskWho(t, ai);
  const working = d.state === "working";
  const s = deskSteps(t, working);
  const tasks = o.tasks && o.tasks.total > 0 && !s.steps ? o.tasks : null;
  const edge = (kind: EdgeKind) => (tasks ? { steps: tasks.total, done: tasks.done, kind } : s.steps ? { steps: s.steps, done: s.done, kind } : null);
  const line = (state: DeskState, word: string, note: string, kind: EdgeKind, more: Partial<CardDesk> = {}): CardDesk => ({ who, state, word, note, warn: false, pick: false, edge: edge(kind), ...more });
  if (!who) return line("plain", "Nobody sits here yet", "", "idle", { who: null });
  if (t.status === "done") return line("done", "Done", "", "idle", { edge: null });
  if (working) {
    const quiet = t.stalled?.minutes ? `quiet for ${t.stalled.minutes} min` : "";
    return line("working", "Working", quiet || (s.steps ? `Step ${s.now} of ${s.steps}` : ""), "working");
  }
  const back = at(d.restsTill, now);
  const far = d.meeting ? (d.meeting.total ? `${d.meeting.done} of ${d.meeting.total} done` : "") : "";
  const reviewers = t.huddleLine?.working;
  if (d.state === "meeting") return d.byItself != null
    ? line("resting", "Resting", [back && `till ${back}`, far].filter(Boolean).join(" · "), "resting")
    : line("meeting", "Waiting for review", [reviewers && `${reviewers} reviewing`, far].filter(Boolean).join(" · "), "waiting");
  if (d.state === "pick") return line("choose", "Who carries on?", back ? `Credit at ${back}` : "", "needs", { warn: true, pick: true });
  if (d.state === "rest") return line("resting", "Resting", back && `till ${back}`, "resting");
  if (d.state === "back") return line("needs", "Needs your answer", "the meeting asks you", "needs", { warn: true });
  if (d.state === "need") {
    const a = t.attention;
    if (a?.kind === "share") return line("needs", a.label, "", "needs", { warn: true });
    if (a?.kind === "failed" || t.outcome === "failed") return line("needs", "Got stuck", "", "needs", { warn: true });
    if (a?.kind === "proposal") return line("needs", "Has a proposal", "", "needs", { warn: true });
    if (a?.kind === "reply") return line("needs", "Answered", "your turn", "needs", { warn: true });
    if (a?.kind === "blocked" && a.label !== "Blocked") return line("needs", "Can't go on", midSentence(a.label), "needs", { warn: true });
    return line("needs", "Needs your answer", a && !PLAIN_ASK.test(a.label) ? midSentence(a.label).replace(/ (steps|tasks) need you$/, " tasks") : "", "needs", { warn: true });
  }
  const files = t.changeSize?.files;
  if (o.works) return line("working", "Working", o.works, "working");
  if (d.state === "done") return line("done", "Ready for you", files ? `${files} file${files === 1 ? "" : "s"}` : s.steps ? `${s.done} of ${s.steps}` : "", "idle");
  if (t.status === "backlog") return line("plain", "Starts here", "", "idle");
  return line("plain", t.status === "ready" ? "Starts soon" : t.outcome === "stopped" ? "Stopped" : "Waiting", "", "idle");
}

/** The message box's placeholder for the desk's state; null: the box's own words (a plan to shape, a form to fill). */
export function boxWords(v: DeskView, d: Desk | undefined, phone: boolean, now: number, quiet = false): string | null {
  if (v.act === "signin") return phone ? "Saved for your teammate" : "Saved here until someone sits down";
  if (!v.who) return "Choose a teammate";
  const name = v.unnamed ? "the teammate" : `@${v.who}`, start = v.unnamed ? "The teammate" : name;
  if (v.state === "choose") return phone ? "Pick someone, or @ them" : "Pick who carries on, or @ someone";
  if (v.state === "resting") {
    const back = at(d?.restsTill, now);
    return back ? (phone ? `${start} reads this at ${back}` : `Message ${name}, it reads this at ${back}`) : `${start} reads this when it is back`;
  }
  if (v.state === "needs" && !v.person) return "Or answer in your words";
  if (quiet) return "Reply in this ticket";
  return phone ? `Message ${name}` : `Message ${name}, or @ someone`;
}

/** An option row's line in "Who carries on?": how it knows the ticket, else how busy it is. */
export function optionLine(o: DeskOption, now: number, atDesk: string): string {
  if (!o.canWork) {
    if (o.sameAi && o.restsTill) return `Same credit as @${atDesk}, back at ${at(o.restsTill, now)}`;
    return o.restsTill ? `Rests till ${at(o.restsTill, now)}` : (o.why ?? "Can't work now").replace(/\.$/, "");
  }
  const when = o.lastHere ? ` at ${at(o.lastHere, now)}` : "";
  if (o.visiting) return "Visiting this desk now";
  if (o.knows === "started") return "Started this ticket";
  if (o.knows === "worked") return `Worked at this desk${when}`;
  if (o.knows === "visited") return `Visited this desk${when}`;
  return o.desks ? `At ${o.desks} other ${o.desks === 1 ? "desk" : "desks"}` : "Free";
}

/** The bench: who was here or visited (newest first, once each), and what its seat says. */
export function benchSeats(d: Desk | undefined, now: number, max = 4): { who: string; note: string; here: boolean; rests: boolean }[] {
  const out: { who: string; note: string; here: boolean; rests: boolean }[] = [];
  const here = new Set(d?.visiting ?? []);
  for (const b of [...(d?.been ?? [])].reverse()) {
    if (b.who === d?.who || out.some((x) => x.who === b.who)) continue;
    const rests = !!b.restsTill && Date.parse(b.restsTill) > now;
    const time = b.to ?? b.from;
    out.push({ who: b.who, here: here.has(b.who), rests, note: here.has(b.who) ? "visiting now" : rests ? `rests till ${at(b.restsTill, now)}` : b.kind === "visit" ? `visited${time ? ` ${at(time, now)}` : ""}` : "was here" });
  }
  for (const w of here) if (!out.some((x) => x.who === w)) out.unshift({ who: w, note: "visiting now", here: true, rests: false });
  return out.slice(0, max);
}

/** The step a hand-over went on from: the first one not finished by then. Null with no plan, or once all were done. */
export function stepAt(plan: PlanLike | null | undefined, iso: string): number | null {
  const kept = plan?.items.filter((i) => i.state !== "dropped") ?? [];
  if (!kept.length || (plan!.runStartedAt ?? plan!.at) > iso) return null;
  const done = kept.filter((i) => i.endedAt && i.endedAt <= iso).length;
  return done < kept.length ? done + 1 : null;
}
