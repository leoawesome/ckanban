// Words and small rules of the Team screen: the list's order, filters and "where" line, a place's words on a teammate's
// page, and the hand-over's defaults. Pure: no DOM, no React, no api import (the root typecheck reaches it via tests).
import type { Attention } from "../../lib/api/types/helper";
import { needAction, needKind } from "../board/needMe";
import { resultBadge } from "../files/taskResults";
import type { DeskState } from "../desk/desk";

/** The parts of a teammate (GET /teammates) these rules read. */
export interface MateFacts {
  name: string;
  handle?: string;
  label?: string;
  does?: string;
  isDefault: boolean;
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
  jobs?: { id: string; kind?: string; title?: string; enabled?: boolean }[];
  counts?: { desks: number; visiting: number; meetings: number; tasks: number; chats?: number; needsYou: number };
}

export type Filter = "all" | "busy" | "rest";

/** Why `m` can't do this job, as the server says it (`may_do`); undefined: it can. Every job but a schedule reads text from outside. */
export function jobOff(m: { scope?: string; outsideJobs?: { alerts?: boolean; can: boolean; why: string | null } }, job: { kind: string; scope: string }): string | undefined {
  if (job.kind === "schedule") return undefined;
  if (m.outsideJobs && !m.outsideJobs.can && !(job.kind === "alerts" && m.outsideJobs.alerts)) return m.outsideJobs.why ?? "Can't do this job";
  if (m.scope === "board" && (job.kind === "alerts" || job.scope === "global")) return "Only on this board, and this job is for all boards";
  return undefined;
}

/** The jobs that run: a paused schedule doesn't count (only schedules have `enabled`). */
const running = (m: MateFacts) => (m.jobs ?? []).filter((j) => j.enabled !== false);

/** A job's grey line on the teammate's page: "Every Monday at 10:00", "Paused · Every Monday at 10:00", or why nobody does it. */
export const jobNote = (j: { note?: string; off: string | null; enabled?: boolean }): string | undefined =>
  [j.enabled === false && "Paused", j.off ?? j.note].filter(Boolean).join(" · ") || undefined;

/** Find shows from this many teammates (the design: "Find appears from 13 teammates"). */
export const FIND_FROM = 13;

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Default first, then A to Z by handle, so nobody moves around. */
export const teamOrder = <T extends Pick<MateFacts, "name" | "handle" | "isDefault">>(list: T[]): T[] =>
  [...list].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.handle ?? a.name).localeCompare(b.handle ?? b.name));

const placeCount = (m: MateFacts) => {
  const c = m.counts;
  return c ? c.desks + c.visiting + c.meetings + c.tasks + (c.chats ?? 0) : 0;
};

/** ["2 desks", "visiting 1", "1 meeting"]: everywhere it is right now. */
function placesWords(m: MateFacts): string[] {
  const c = m.counts;
  if (!c) return [];
  return [
    c.desks ? plural(c.desks, "desk") : "",
    c.visiting ? (c.desks ? `visiting ${c.visiting}` : `Visiting ${plural(c.visiting, "desk")}`) : "",
    c.meetings ? plural(c.meetings, "meeting") : "",
    c.tasks ? plural(c.tasks, "task") : "",
    c.chats ? plural(c.chats, "chat") : "",
  ].filter(Boolean);
}

/** Somewhere right now and able to work. */
export const isBusy = (m: MateFacts) => m.canWork && placeCount(m) > 0;
export const isResting = (m: MateFacts) => !m.canWork;

/** The list after the filter and the find box ("@qa" or "qa"; also the plain name and what it does). */
export function filterMates<T extends MateFacts>(list: T[], filter: Filter, q: string): T[] {
  const s = q.trim().toLowerCase().replace(/^@/, "");
  return list.filter((m) => (filter === "busy" ? isBusy(m) : filter === "rest" ? isResting(m) : true)
    && (!s || [m.handle ?? m.name, m.label ?? "", m.does ?? ""].some((x) => x.toLowerCase().includes(s))));
}

/** "16:00" (today) or "Tue 16:00". `clock` formats a time of day; `now` for tests. */
export function tillText(iso: string | null, clock: (iso: string) => string, now = Date.now()): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const today = new Date(now);
  const same = at.toDateString() === today.toDateString();
  return same ? clock(iso) : `${at.toLocaleDateString("en-GB", { weekday: "short" })} ${clock(iso)}`;
}

/** Why it can't work, as a short list word: "Resting till 16:00", else the first sentence of why ("Not signed in"). */
export function restText(m: Pick<MateFacts, "restsTill" | "why">, clock: (iso: string) => string, now = Date.now()): string {
  const t = tillText(m.restsTill, clock, now);
  if (t) return `Resting till ${t}`;
  return m.why ? m.why.replace(/\.$/, "") : "Resting";
}

export interface WhereWords {
  /** "2 desks, 2 meetings", "Resting till 17:30", "3 jobs". */
  where?: string;
  /** Grey: nothing the user needs to do. */
  quiet?: boolean;
  /** Amber: "1 needs you". */
  needs?: string;
  /** The face's state. */
  state: DeskState;
}

/** A list row's right side, as the design words it: free teammates say nothing. */
export function whereWords(m: MateFacts, clock: (iso: string) => string, now = Date.now()): WhereWords {
  const needs = m.counts?.needsYou ? `${m.counts.needsYou} ${m.counts.needsYou === 1 ? "needs" : "need"} you` : undefined;
  if (!m.canWork) return { where: restText(m, clock, now), quiet: true, needs, state: needs ? "choose" : "resting" };
  const parts = placesWords(m);
  if (parts.length) return { where: parts.join(", "), needs, state: needs ? "needs" : "working" };
  const jobs = running(m).length;
  return jobs ? { where: plural(jobs, "job"), quiet: true, state: "plain" } : { state: "plain" };
}

/** What a teammate runs on: "Opus 5.5, high effort", or "Codex default" when its model follows the AI's own. */
export function runsOnText(r: { aiName: string; model: string | null; modelLabel: string | null; effort: string | null }): string {
  return [r.model ? r.modelLabel ?? r.model : `${r.aiName} default`, r.effort && `${r.effort} effort`].filter(Boolean).join(", ");
}

/** A card's tag: its desks and jobs ("2 desks, 1 job"), or "Free". */
export function cardTag(m: MateFacts): string | null {
  const jobs = running(m).length;
  const parts = [...placesWords(m), jobs ? plural(jobs, "job") : ""].filter(Boolean);
  return parts.join(", ") || (m.canWork ? "Free" : null);
}

/** Whether a card can name what it is doing: only then are its places asked for. */
export const hasPlaces = (m: MateFacts) => placeCount(m) > 0;

/** A card's line: what it is doing now, one thing in words. `places` is null until they are loaded. */
export function cardNow(m: MateFacts, places: (PlaceFacts & { title: string })[] | null, clock: (iso: string) => string, now = Date.now()): string {
  const rest = m.canWork ? null : restText(m, clock, now);
  // The one the user is needed at first, then real work, then anything else.
  const rank = (p: PlaceFacts) => (placeNeeds(p) ? 0 : p.state === "working" ? 1 : p.kind === "meeting" ? 2 : 3);
  const p = [...(places ?? [])].sort((a, b) => rank(a) - rank(b))[0];
  if (p && placeNeeds(p)) return `Needs you on “${p.title}”`;
  if (rest) return rest;
  if (p) {
    if (p.kind === "chat") return "Chatting with you";
    const what = p.kind === "meeting" ? "In a meeting on" : p.kind === "visit" ? "Visiting" : p.state === "working" ? "Working on" : "At the desk of";
    return `${what} “${p.title}”`;
  }
  // Busy, but its places are still loading or couldn't be read: the tag already counts them.
  if (hasPlaces(m)) return "Busy right now";
  const jobs = running(m);
  const schedules = jobs.filter((j) => j.kind === "schedule").length;
  const own = jobs.filter((j) => j.kind !== "schedule" && j.title).map((j) => j.title!);
  if (schedules) return own.length ? `${own.join(", ")}, and ${plural(schedules, "schedule")}` : `Runs ${plural(schedules, "schedule")}`;
  return own.join(", ") || "Nothing right now";
}

/** "Everyone is resting": the one back first, or null while someone can work (or there is only one). */
export function everyoneResting(list: MateFacts[], clock: (iso: string) => string, now = Date.now()): string | null {
  if (list.length < 2 || list.some((m) => m.canWork)) return null;
  const timed = list.filter((m) => m.restsTill).sort((a, b) => Date.parse(a.restsTill!) - Date.parse(b.restsTill!));
  const first = timed[0];
  const back = first ? `@${first.handle ?? first.name} is back first, at ${tillText(first.restsTill, clock, now)}. ` : "";
  return `${back}Each desk carries on by itself when its own teammate is back.`;
}

/** Nobody can work and nobody is resting with a time: no AI is signed in (the design's "Nobody can work yet"). */
export const nobodyCanWork = (list: MateFacts[]): boolean => list.length > 0 && list.every((m) => !m.canWork && !m.restsTill);

/** What the row uses to explain why a ticket needs attention. */
interface DeskReason {
  kind?: string;
  state?: string;
  attention?: Attention | null;
  planReady?: boolean;
  outcome?: string | null;
  note?: string | null;
}

/** A place on a teammate's page (GET teammates/:name/now). */
export interface PlaceFacts extends DeskReason {
  kind: "desk" | "task" | "visit" | "meeting" | "chat";
  state: string;
  note: string | null;
  step: number | null;
  steps: number | null;
  restsTill: string | null;
  since?: string | null;
}

/** The same reason on Right now and in both handovers. Only the row has a button. */
export function placeNeed({ kind, state, attention, planReady, outcome, note }: DeskReason) {
  if (state === "pick") return { text: "Resting. Pick who carries on", button: "Pick" };
  if (state === "back") return { text: "Huddle", button: "Open huddle" };
  if (kind === "meeting") return { text: note || "Needs you", button: "Open" };
  if (kind === "task" && (outcome === "needs_input" || outcome === "blocked" || outcome === "failed")) {
    return { text: resultBadge({ outcome }).text, button: outcome === "needs_input" ? "Open" : "See why" };
  }
  if (!attention) return { text: "Needs you", button: "Open" };
  // Unlike a failed card, this line doesn't print the error, so keep the "See why" action.
  const button = needAction({ attention, planReady }).label;
  const question = attention.kind === "questions" && (button === "Answer" || button === "Reply");
  return { text: question ? "Needs your answer" : needKind({ attention, planReady }).text, button };
}

/** A place needs the user. */
export const placeNeeds = (p: Pick<PlaceFacts, "state">) => p.state === "need" || p.state === "pick" || p.state === "back";

/** The face's state for a place. */
export function placeState(p: PlaceFacts): DeskState {
  if (p.state === "pick") return "choose";
  if (placeNeeds(p)) return "needs";
  if (p.state === "rest") return "resting";
  if (p.kind === "meeting") return p.state === "done" ? "done" : "meeting";
  if (p.state === "working") return "working";
  return p.state === "done" ? "done" : "plain";
}

const minutes = (since: string | null | undefined, now: number): string | null => {
  if (!since) return null;
  const m = Math.round((now - Date.parse(since)) / 60000);
  if (!Number.isFinite(m) || m < 0) return null;
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h` : plural(Math.floor(h / 24), "day");
};

/** The grey line under a place's title: "Working, 12 min", "Needs your answer", "Resting, carries on by itself at 17:30". */
export function placeNote(p: PlaceFacts, clock: (iso: string) => string, now = Date.now()): string {
  if (placeNeeds(p)) return placeNeed(p).text;
  if (p.state === "working" && p.attention?.kind === "stalled") return p.attention.label;
  const till = tillText(p.restsTill, clock, now);
  const took = minutes(p.since, now);
  if (p.kind === "visit") return p.state === "rest" ? `Visiting, rests till ${till ?? "later"}` : `Visiting${took ? `, asked ${took === "just now" ? took : `${took} ago`}` : ""}`;
  if (p.kind === "meeting") {
    const how = p.steps ? `${p.step ?? 0} of ${p.steps} done` : p.note ?? "Just started";
    return p.state === "rest" ? `Resting, answers at ${till ?? "its reset"}` : `${p.note && p.steps ? `${p.note}, ` : ""}${how}`;
  }
  if (p.kind === "chat") return `Chatting with you${took ? `, ${took}` : ""}`;
  switch (p.state) {
    case "working": return `${p.kind === "task" ? "A task, working" : "Working"}${took && took !== "just now" ? `, ${took}` : ""}`;
    case "rest": return till ? `Resting, carries on by itself at ${till}` : "Resting";
    case "done": return p.note ?? "Done";
    default: return p.note ?? "Waiting";
  }
}

/** "3 of 7" for a place with steps: the step a desk is on (the server counts from 1, as the board card does), or how
 *  many a meeting has done. */
export const stepText = (p: Pick<PlaceFacts, "step" | "steps">): string | null => (p.steps ? `${Math.min(p.steps, p.step ?? 0)} of ${p.steps}` : null);

/** How many of a place's steps are done, for its edge: the ones before a desk's step, all when it finished on its last. */
export function stepsDone(p: Pick<PlaceFacts, "kind" | "state" | "step" | "steps">): number {
  const step = p.step ?? 0;
  return p.kind === "meeting" || (p.state === "done" && step === p.steps) ? step : Math.max(0, step - 1);
}

/** Under the places: "2 desks and 2 meetings. Each has its own conversation, so answers in one stay there." */
export function placesNote(places: Pick<PlaceFacts, "kind">[]): string | null {
  if (places.length < 2) return null;
  const desks = places.filter((p) => p.kind === "desk" || p.kind === "task").length;
  const visits = places.filter((p) => p.kind === "visit").length;
  const meetings = places.filter((p) => p.kind === "meeting").length;
  const chats = places.filter((p) => p.kind === "chat").length;
  const parts = [desks && plural(desks, "desk"), visits && plural(visits, "visit"), meetings && plural(meetings, "meeting"), chats && plural(chats, "chat")].filter(Boolean) as string[];
  const words = parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `${words}. Each has its own conversation, so answers in one stay there.`;
}

/** What the Right now section says when it is somewhere nowhere. */
export function nowhereText(m: MateFacts, clock: (iso: string) => string, now = Date.now()): string {
  if (!m.canWork) return restText(m, clock, now);
  return running(m).length ? "On no desk. Its jobs run by themselves." : `Free. Ask it over with @${m.handle ?? m.name} on any ticket.`;
}

/** The taker each hand-over key starts with: the one picked, else the new default the user just chose (the sheet says
 *  "Everything goes to @x"), else its suggestion, else the first who may. */
export function startTakers(items: { key: string; suggested: string | null; takers: string[] }[], picked: Record<string, string> = {}, prefer?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  const may = (i: { takers: string[] }, n: string | null | undefined): n is string => !!n && i.takers.includes(n);
  for (const i of items) {
    const t = may(i, picked[i.key]) ? picked[i.key] : may(i, prefer) ? prefer : may(i, i.suggested) ? i.suggested : i.takers[0];
    if (t) out[i.key] = t;
  }
  return out;
}

/** The new default a deletion goes out with: the one the user picked while it still can be, else the suggested one. */
export const newDefault = (d: { suggested: string | null; takers: string[] } | null, picked: string | null): string | null =>
  d ? (picked && d.takers.includes(picked) ? picked : d.suggested) : null;

/** What goes on after the deletion: "It still takes part in 1 meeting and answers at 2 desks it visits, then it is gone."
 *  And what doesn't: "1 message waits for it and gets no answer. Take it back, or ask someone else." */
export function leavesText(meetings: number, visits: { answers: boolean; unanswered: number }[]): string | null {
  const desks = visits.filter((v) => v.answers).length;
  const left = visits.reduce((n, v) => n + v.unanswered, 0);
  const goes = [meetings && `takes part in ${plural(meetings, "meeting")}`, desks && `answers at ${plural(desks, "desk")} it visits`].filter(Boolean);
  const out = [
    goes.length ? `It still ${goes.join(" and ")}, then it is gone.` : "",
    left ? `${left === 1 ? "1 message waits for it and gets no answer. Take it" : `${left} messages wait for it and get no answer. Take them`} back, or ask someone else.` : "",
  ].filter(Boolean);
  return out.length ? out.join(" ") : null;
}

/** The hint under the Name field: how to call them, or what is wrong with the name. */
export function handleHint(handle: string, problem: string | null): string {
  return problem ?? `Write @${handle} to call them`;
}

/** Where a desk being handed over stands. */
export function deskStepText(i: DeskReason & { status?: string; running?: boolean; step?: number | null; steps?: number | null }): string {
  if (i.state && placeNeeds({ state: i.state })) {
    const steps = stepText({ step: i.step ?? 1, steps: i.steps ?? null });
    return placeNeed(i).text + (steps ? `, step ${steps}` : "");
  }
  if (i.attention?.kind === "stalled") return i.attention.label;
  if (i.steps) return `From step ${Math.min(i.steps, i.step ?? 1)} of ${i.steps}`;
  if (i.running) return "Working now";
  if (i.status === "review" && i.outcome === "stopped") return "Stopped";
  if (i.status === "review" || i.state === "done") return "Ready for review";
  if (i.status === "planning") return "Planning";
  return i.status === "in_progress" ? "Waiting" : "Not started yet";
}


/** A job or desk's second line in "Who takes over": what it is, then its board when they are on
 *  more than one (the jobs for every board have none). */
export function handoverNote(i: { note?: string; board: string | null; boardName: string | null } & Parameters<typeof deskStepText>[0], all: { board: string | null }[], desk: boolean): string {
  const what = desk ? deskStepText(i) : (i.note ?? "");
  return `${what}${i.boardName && all.some((x) => x.board !== i.board) ? ` · ${i.boardName}` : ""}`;
}
