// Words and small rules of the Team screen: the list's order, filters and "where" line, a place's words on a teammate's
// page, and the hand-over's defaults. Pure: no DOM, no React, no api import (the root typecheck reaches it via tests).
import type { DeskState } from "../desk/desk";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import { accountById, topPercent, usageOf } from "../claudeAccounts/accountsText";
import type { UsageResult } from "../usage/usage";

/** The parts of a teammate (GET /teammates) these rules read. */
export interface MateFacts {
  name: string;
  label?: string;
  does?: string;
  isDefault: boolean;
  canWork: boolean;
  restsTill: string | null;
  why: string | null;
  jobs?: { id: string }[];
  counts?: { desks: number; visiting: number; meetings: number; tasks: number; chats?: number; needsYou: number };
}

export type Filter = "all" | "busy" | "rest";

/** Why `m` can't do this job, as the server says it (`may_do`); undefined: it can. Every job but a schedule reads text from outside. */
export function jobOff(m: { scope?: string; outsideJobs?: { can: boolean; why: string | null } }, job: { kind: string; scope: string }): string | undefined {
  if (job.kind === "schedule") return undefined;
  if (m.outsideJobs && !m.outsideJobs.can) return m.outsideJobs.why ?? "Can't do this job";
  if (m.scope === "board" && (job.kind === "alerts" || job.scope === "global")) return "Only on this board, and this job is for all boards";
  return undefined;
}

/** Find shows from this many teammates (the design: "Find appears from 13 teammates"). */
export const FIND_FROM = 13;

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Default first, then A to Z by handle, so nobody moves around. */
export const teamOrder = <T extends Pick<MateFacts, "name" | "isDefault">>(list: T[]): T[] =>
  [...list].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));

const placeCount = (m: MateFacts) => {
  const c = m.counts;
  return c ? c.desks + c.visiting + c.meetings + c.tasks + (c.chats ?? 0) : 0;
};

/** Somewhere right now and able to work. */
export const isBusy = (m: MateFacts) => m.canWork && placeCount(m) > 0;
export const isResting = (m: MateFacts) => !m.canWork;

/** The list after the filter and the find box ("@qa" or "qa"; also the plain name and what it does). */
export function filterMates<T extends MateFacts>(list: T[], filter: Filter, q: string): T[] {
  const s = q.trim().toLowerCase().replace(/^@/, "");
  return list.filter((m) => (filter === "busy" ? isBusy(m) : filter === "rest" ? isResting(m) : true)
    && (!s || [m.name, m.label ?? "", m.does ?? ""].some((x) => x.toLowerCase().includes(s))));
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
  const c = m.counts ?? { desks: 0, visiting: 0, meetings: 0, tasks: 0, chats: 0, needsYou: 0 };
  const needs = c.needsYou ? `${c.needsYou} needs you` : undefined;
  if (!m.canWork) return { where: restText(m, clock, now), quiet: true, needs, state: needs ? "choose" : "resting" };
  const parts = [
    c.desks ? plural(c.desks, "desk") : "",
    c.visiting ? (c.desks ? `visiting ${c.visiting}` : `Visiting ${plural(c.visiting, "desk")}`) : "",
    c.meetings ? plural(c.meetings, "meeting") : "",
    c.tasks ? plural(c.tasks, "task") : "",
    c.chats ? plural(c.chats, "chat") : "",
  ].filter(Boolean);
  if (parts.length) return { where: parts.join(", "), needs, state: needs ? "needs" : "working" };
  const jobs = m.jobs?.length ?? 0;
  return jobs ? { where: plural(jobs, "job"), quiet: true, state: "plain" } : { state: "plain" };
}

/** "Everyone is resting": the one back first, or null while someone can work (or there is only one). */
export function everyoneResting(list: MateFacts[], clock: (iso: string) => string, now = Date.now()): string | null {
  if (list.length < 2 || list.some((m) => m.canWork)) return null;
  const timed = list.filter((m) => m.restsTill).sort((a, b) => Date.parse(a.restsTill!) - Date.parse(b.restsTill!));
  const first = timed[0];
  const back = first ? `@${first.name} is back first, at ${tillText(first.restsTill, clock, now)}. ` : "";
  return `${back}Each desk carries on by itself when its own teammate is back.`;
}

/** Nobody can work and nobody is resting with a time: no AI is signed in (the design's "Nobody can work yet"). */
export const nobodyCanWork = (list: MateFacts[]): boolean => list.length > 0 && list.every((m) => !m.canWork && !m.restsTill);

/** A place on a teammate's page (GET teammates/:name/now). */
export interface PlaceFacts {
  kind: "desk" | "task" | "visit" | "meeting" | "chat";
  state: string;
  note: string | null;
  step: number | null;
  steps: number | null;
  restsTill: string | null;
  since?: string | null;
}

/** A place needs the user's answer. */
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
  const till = tillText(p.restsTill, clock, now);
  const took = minutes(p.since, now);
  if (p.kind === "visit") return p.state === "rest" ? `Visiting, rests till ${till ?? "later"}` : `Visiting${took ? `, asked ${took === "just now" ? took : `${took} ago`}` : ""}`;
  if (p.kind === "meeting") {
    const how = p.steps ? `${p.step ?? 0} of ${p.steps} done` : p.note ?? "Just started";
    return p.state === "rest" ? `Resting, answers at ${till ?? "its reset"}` : p.state === "need" ? "Needs your answer" : `${p.note && p.steps ? `${p.note}, ` : ""}${how}`;
  }
  if (p.kind === "chat") return `Chatting with you${took ? `, ${took}` : ""}`;
  switch (p.state) {
    case "working": return `${p.kind === "task" ? "A task, working" : "Working"}${took && took !== "just now" ? `, ${took}` : ""}`;
    case "need": return "Needs your answer";
    case "pick": return "Resting. Pick who carries on";
    case "back": return "Back. Say when to start";
    case "rest": return till ? `Resting, carries on by itself at ${till}` : "Resting";
    case "done": return p.note ?? "Done";
    default: return p.note ?? "Waiting";
  }
}

/** "3 of 7" for a place with steps. */
export const stepText = (p: Pick<PlaceFacts, "step" | "steps">): string | null => (p.steps ? `${Math.min(p.steps, (p.step ?? 0) + 1)} of ${p.steps}` : null);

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
  return m.jobs?.length ? "On no desk. Its jobs run by themselves." : `Free. Ask it over with @${m.name} on any ticket.`;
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

/** Where a memory line came from, in plain words: "You wrote this", "From @qa", "From a meeting", "From a ticket". */
export function sourceText(s: { kind: string; by?: string | null }): string {
  switch (s.kind) {
    case "user": return "You wrote this";
    case "teammate": return s.by ? `From @${s.by}` : "From a teammate";
    case "meeting": return s.by ? `From a meeting, by @${s.by}` : "From a meeting";
    case "ticket": return "From your correction on a ticket";
    default: return "Older line";
  }
}

/** "15 Nov" from "2026-11-15". */
export const shortDate = (d: string): string => new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** Where a desk being handed over stands. */
export function deskStepText(i: { status?: string; state?: string; running?: boolean; step?: number | null; steps?: number | null }): string {
  if (i.steps) return `From step ${Math.min(i.steps, (i.step ?? 0) + 1)} of ${i.steps}`;
  if (i.running) return "Working now";
  if (i.state === "need") return "Needs your answer";
  if (i.status === "review" || i.state === "done") return "Ready for review";
  if (i.status === "planning") return "Planning";
  return i.status === "in_progress" ? "Waiting" : "Not started yet";
}

/** The Claude accounts under "Runs on", with how full each one's fullest limit is; null with one account and no pin.
 *  `aUsage`: account A's use (GET /api/usage), which the accounts list leaves out. */
export function accountsLine(pin: { id: string; name: string } | null, s: ClaudeAccountsState | null, aUsage: UsageResult | null): string | null {
  if (!s?.accounts.length) return null;
  const detail = (id: string) => {
    const a = accountById(s, id);
    if (!a) return null;
    if (a.signedIn === false) return "signed out";
    const p = topPercent(usageOf(a, aUsage));
    return p === null ? null : `${Math.round(p)}% used`;
  };
  if (pin) return [`Only ${pin.name}`, detail(pin.id)].filter(Boolean).join(", ");
  if (s.accounts.length < 2) return null;
  const each = s.accounts.map((a) => [a.name, detail(a.id)].filter(Boolean).join(" "));
  const names = s.accounts.some((a) => detail(a.id)) ? each.join(", ") : `${each.slice(0, -1).join(", ")} and ${each.at(-1)}`;
  const moves = s.auto ? ` Moves to ${s.accounts.length > 2 ? "another" : "the other"} when one runs out.` : "";
  return `${plural(s.accounts.length, "account")}: ${names}.${moves}`;
}

/** A job or desk's second line in "Who takes over": what it is, then its board when they are on
 *  more than one (the jobs for every board have none). */
export function handoverNote(i: { note?: string; board: string | null; boardName: string | null } & Parameters<typeof deskStepText>[0], all: { board: string | null }[], desk: boolean): string {
  const what = desk ? deskStepText(i) : (i.note ?? "");
  return `${what}${i.boardName && all.some((x) => x.board !== i.board) ? ` · ${i.boardName}` : ""}`;
}
