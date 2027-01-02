/** Huddle helpers on the fields used here of api.ts's types (kept DOM-free so the root typecheck and tests can import it). */
import { limitDollars, pctAndDollars, planOf, planPct, usdToPlanPct } from "../../lib/plan";
import type { PlanUsed } from "../../lib/api/types/usage";

interface HuddleLike { hostTicket: string; status: string; createdAt: string }
interface ParticipantLike {
  handle: string;
  role: string;
  kind: string;
  mode: string;
  status: string;
  statusReason?: string | null;
  lastActivity?: string | null;
  error?: string | null;
  /** Its teammate was deleted while the huddle went on. */
  gone?: boolean;
  costUsd?: number;
}
interface EntryLike { botId?: string; roleId?: string; preset?: string; role?: string; count?: number; handle?: string }

/** The huddle a ticket's Huddle tab shows: the one picked by `id`, else its open one, else the newest closed one (history). */
export function pickHuddle<H extends HuddleLike & { id: string }>(list: H[], ticketId: string, id?: string | null): H | null {
  const mine = ticketHuddles(list, ticketId);
  return (id ? mine.find((h) => h.id === id) : undefined) ?? mine.find((h) => h.status !== "closed") ?? mine[0] ?? null;
}

/** The huddles a ticket hosted (its rounds), newest first. */
export function ticketHuddles<H extends HuddleLike>(list: H[], ticketId: string): H[] {
  return list.filter((h) => h.hostTicket === ticketId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** A huddle's round on its ticket: 1 for the first one started. */
export const huddleRound = <H extends HuddleLike & { id: string }>(list: H[], h: H) =>
  list.filter((x) => x.hostTicket === h.hostTicket && x.createdAt <= h.createdAt).length;

/** "Round 2" when the huddle's ticket hosted more than one (lists by host title would show the same title twice), else null. */
export function roundTag<H extends HuddleLike & { id: string }>(list: H[], h: H): string | null {
  return list.some((x) => x.hostTicket === h.hostTicket && x.id !== h.id) ? `Round ${huddleRound(list, h)}` : null;
}

const TITLE_MAX = 48;

/** What the switcher calls a huddle: the brief's goal (or first line), else its template, else the day it started. */
export function huddleTitle(h: HuddleLike & { brief?: { text: string } | null; template?: string | null }): string {
  const lines = (h.brief?.text ?? "").split("\n").map((l) => l.replace(/^[\s#>*-]+/, "").replace(/\*\*|__/g, "").trim()).filter(Boolean);
  const goal = lines.map((l) => /^goal\s*[:\-–]\s*(.+)/i.exec(l)?.[1]).find(Boolean);
  const line = goal ?? lines[0];
  const text = line ? line[0].toUpperCase() + line.slice(1) : h.template ?? new Date(h.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1).trimEnd()}…` : text;
}

/** Messages by seq, without duplicates (live events and fetched pages overlap). */
export function mergeMessages<M extends { seq: number }>(a: M[], b: M[]): M[] {
  const bySeq = new Map<number, M>();
  for (const m of [...a, ...b]) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

/**
 * The huddle with one participant's lastActivity (and its turn's live cost and its conversation size, when given)
 * changed (huddle.activity events).
 */
export function withActivity<H extends { participants: { handle: string; lastActivity?: string | null; liveCostUsd?: number; contextTokens?: number }[] }>(
  h: H, handle: string, lastActivity: string | null, liveCostUsd?: number, contextTokens?: number,
): H {
  const same = (p: H["participants"][number]) => p.lastActivity === lastActivity && (liveCostUsd === undefined || p.liveCostUsd === liveCostUsd)
    && (contextTokens === undefined || p.contextTokens === contextTokens);
  if (!h.participants.some((p) => p.handle === handle && !same(p))) return h;
  return {
    ...h,
    participants: h.participants.map((p) => (p.handle === handle
      ? { ...p, lastActivity, ...(liveCostUsd !== undefined ? { liveCostUsd } : {}), ...(contextTokens !== undefined ? { contextTokens } : {}) }
      : p)),
  };
}

/** Context tag at or above this many tokens is warn-coloured: every step re-reads a big conversation. */
export const BIG_CONTEXT_TOKENS = 120_000;

/** "42k chat size", "850 chat size", "1.2M chat size": how much Claude re-reads each step. */
export function contextText(tokens: number): string {
  const n = tokens >= 1e6 ? `${(tokens / 1e6).toFixed(1).replace(/\.0$/, "")}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
  return `${n} chat size`;
}

/** Where a post came in from, for its tooltip; null for system messages and old posts without a source. */
export function sourceLabel(source: string | undefined): string | null {
  if (source === "ui") return "Sent from the board";
  if (source === "mcp") return "Sent through the ckanban MCP tools (or CLI)";
  if (source === "none") return "Sent with no client header (a script or a direct API call)";
  return null;
}

/** Avatar letters: first letter, plus the number of a numbered copy (qa-2: Q2). */
export function handleInitials(handle: string): string {
  const n = handle.match(/-(\d+)$/)?.[1];
  return `${(handle[0] ?? "?").toUpperCase()}${n ?? ""}`.slice(0, 3);
}

/** The role shown after a roster handle ("Researcher"); null when it only repeats the handle. Humans read "human". */
export function participantRole(p: Pick<ParticipantLike, "handle" | "role" | "kind" | "gone">): string | null {
  if (p.kind === "human") return "human";
  if (p.gone) return "deleted from your team";
  const role = p.role?.trim();
  return role && handleBase(role) !== handleBase(p.handle) ? role : null;
}

/** The huddle sidebar's width (px): dragged by the user, kept between these and always leaving the feed FEED_MIN. */
export const SIDE_DEFAULT = 290;
export const SIDE_MIN = 240;
export const SIDE_MAX = 520;
export const FEED_MIN = 280;
export const clampSideWidth = (w: number, bodyWidth = 0) =>
  Math.round(Math.max(SIDE_MIN, Math.min(w, SIDE_MAX, bodyWidth ? bodyWidth - FEED_MIN : SIDE_MAX)));

/** One line on what a participant is doing, for the roster. `closed`: the huddle is over, nobody watches. */
export function participantActivity(p: ParticipantLike, closed = false): string {
  if (p.kind === "human") return "you";
  if (p.status === "stopped") return "stopped";
  if (p.status === "failed") return p.error ? `failed: ${p.error.split("\n")[0]}` : "failed";
  if (p.status === "done" || p.status === "blocked") return p.statusReason ? `${p.status}: ${p.statusReason}` : p.status;
  if (p.status === "working") return p.lastActivity || "working…";
  if (p.status === "paused") return p.statusReason ? `paused: ${p.statusReason}` : "paused";
  return p.mode === "monitor" && !closed ? "watching" : "idle";
}

/** @ candidates for the composer: @main first, @all, then the rest (never @you). */
export function mentionCandidates(h: { participants: ParticipantLike[] }): { handle: string; label: string }[] {
  const ps = h.participants.filter((p) => p.kind !== "human");
  const main = ps.find((p) => p.handle === "main");
  return [
    ...(main ? [{ handle: "main", label: `at the desk · ${participantActivity(main)}` }] : []),
    { handle: "all", label: "everyone" },
    ...ps.filter((p) => p.handle !== "main").map((p) => ({ handle: p.handle, label: `${p.role} · ${participantActivity(p)}` })),
  ];
}

/** A message that needs the user: it tags @you (brake and close-request lines too) after `since` (see the daemon's isForYou). */
export const isForYou = (m: { seq: number; from: string; mentions: string[] }, since: number) =>
  m.seq > since && m.from !== "you" && m.mentions.includes("you");

/** Handles a draft tags (known handles and @all), in order, without duplicates. */
export function draftTags(text: string, handles: string[]): string[] {
  const known = new Set([...handles, "all"]);
  const out: string[] = [];
  for (const m of text.matchAll(/(^|[^\w@./-])@([a-z0-9][a-z0-9_-]*)/gi)) {
    const h = m[2].toLowerCase();
    if (known.has(h) && !out.includes(h)) out.push(h);
  }
  return out;
}

/** Who an untagged post wakes: monitors that are not stopped, blocked or done (the daemon's wakes()). */
export const untaggedWakes = (h: { participants: ParticipantLike[] }) =>
  h.participants.filter((p) => p.kind !== "human" && p.mode === "monitor" && !["stopped", "blocked", "done"].includes(p.status)).map((p) => p.handle);

/** The composer's warning for a post without a tag, or null when it tags someone (or is empty). */
export function untaggedHint(text: string, h: { participants: ParticipantLike[] }): string | null {
  if (!text.trim() || draftTags(text, h.participants.map((p) => p.handle)).length) return null;
  const mon = untaggedWakes(h);
  if (!mon.length) return "No @tag: nobody wakes for this. Tag @main, @all or a handle.";
  return `No @tag: only ${mon.map((x) => `@${x}`).join(", ")} (monitor) will see this. Nobody else wakes.`;
}

/** The `@partial` being typed right before the caret, or null. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(/(^|[^\w@./-])@([\w-]*)$/);
  return m ? { start: caret - m[2].length - 1, query: m[2].toLowerCase() } : null;
}

export const DEFAULT_MAX = 8;
/** Longest huddle post (the daemon's POST_MAX) and pinned brief (BRIEF_MAX). */
export const POST_MAX = 2000;
export const BRIEF_MAX = 8000;
/** A huddle's default spending limit (the daemon's DEFAULT_MAX_COST_USD). */
export const DEFAULT_BUDGET = 20;

/** A roster being edited before Start: agent rows, tickets to invite and the coordinator's mode. */
export interface Draft<E extends EntryLike = EntryLike, Mode extends string = string> {
  rows: (E & { key: string })[];
  invites: string[];
  mainMode: Mode | null;
  ownerHosts?: boolean;
  /** Spending limit in USD; the huddle stops when it is spent. */
  maxCostUsd: number;
  /** Template the roster came from: Start sends it, so its rules become the huddle's brief. */
  template?: string | null;
}

interface TemplateLike<E extends EntryLike> { name: string; roster: E[]; maxCostUsd: number | null }

/** The draft after picking a template: its roster (unless `rows` is given) and budget. Null: no template, the rows stay. */
export function applyTemplate<E extends EntryLike, Mode extends string>(d: Draft<E, Mode>, t: TemplateLike<E> | null, rows?: E[]): Draft<E, Mode> {
  if (!t) return { ...d, template: null };
  return { ...d, ownerHosts: undefined, rows: (rows ?? t.roster).map((e) => ({ ...e, key: rowKey() })), maxCostUsd: t.maxCostUsd ?? DEFAULT_BUDGET, template: t.name };
}

let nextKey = 0;
export const rowKey = () => `r${++nextKey}`;

/** `maxCostUsd`: a budget Claude proposed (propose_huddle); default: the board's. */
export function rosterDraft<E extends EntryLike, Mode extends string = string>(roster: E[], maxCostUsd?: number): Draft<E, Mode> {
  return { rows: roster.map((e) => ({ ...e, key: rowKey() })), invites: [], mainMode: null, maxCostUsd: maxCostUsd ?? DEFAULT_BUDGET };
}

/** Claude's proposed template applied to the card's draft: its roster unless Claude gave one, its budget unless Claude gave one. */
export function applyProposedTemplate<E extends EntryLike, Mode extends string>(d: Draft<E, Mode>, t: TemplateLike<E>, roster: E[], maxCostUsd?: number): Draft<E, Mode> {
  const next = applyTemplate(d, t, roster.length ? roster : undefined);
  return maxCostUsd === undefined ? next : { ...next, maxCostUsd };
}

/** Everyone who would join, @main included (the user doesn't count). */
export const draftSize = (d: Draft<any, any>) => 1 + d.rows.reduce((n, r) => n + (r.count ?? 1), 0) + d.invites.length;

export const handleBase = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "agent";
export const rowHandle = (r: EntryLike) => handleBase(r.handle?.trim() || r.preset?.trim() || r.role || "agent");

/** What's wrong with a draft before Start, or null. */
export function draftError(d: Draft<any, any>, max = DEFAULT_MAX): string | null {
  if (!d.rows.length) return "Add at least one role.";
  if (d.rows.some(r => r.unavailable)) return "Replace or remove unavailable seats.";
  if (d.rows.some(r => r.botId && !r.roleId && r.prompt !== undefined && (!r.role?.trim() || !r.prompt?.trim()))) return "Enter a role and instructions.";
  if (d.rows.some((r) => !r.botId && !r.preset && !r.role?.trim())) return "Name each custom role.";
  if (draftSize(d) > max) return `That's ${draftSize(d)} people with the one at the desk, over the limit of ${max}.`;
  if (!(d.maxCostUsd > 0)) return "Set a budget above $0.";
  return null;
}

// ---- Board: card badges and the dock's Huddles list ----

interface BoardHuddleLike extends HuddleLike {
  id: string;
  hostTitle?: string | null;
  seq: number;
  updatedAt: string;
  invited?: string[];
  participants: (ParticipantLike & { ticketId?: string | null })[];
  stopReason?: "budget" | "messages" | "loop" | null;
  maxCostUsd?: number;
  quiet?: boolean;
  idleSince?: string | null;
  forYou?: number;
  findings?: { status: string }[];
}

/** A budget (a limit, so dollars underneath): "$20", "$12.50". */
export const dollars = limitDollars;

/**
 * A huddle's plan numbers, in % of the 5-hour window: what it used and its budget, both at the same recent rate so
 * "3% used of a 9% budget" moves exactly as the dollar budget that stops it does (measured only when there is no rate).
 * `rate`: % per dollar (the huddle's own, else the board's); null without history.
 */
export function huddlePlan(h: { planUsed?: PlanUsed; planBudget?: PlanUsed | null }, spent: number, max: number, boardRate: number | null):
  { rate: number | null; used: number | null; budget: number | null } {
  const ownBudget = planOf(h.planBudget, "fiveHour");
  const rate = ownBudget !== null && max > 0 ? ownBudget / max : boardRate;
  return { rate, used: usdToPlanPct(spent, rate) ?? planOf(h.planUsed, "fiveHour"), budget: ownBudget ?? usdToPlanPct(max, rate) };
}

/** A budget where it is shown or set: "about 9% ($20)"; "$20" without a rate. */
export const budgetText = pctAndDollars;

/** One helper's plan %: measured (agents), else its dollars at the rate (@main's huddle replies); null without either. */
export function memberPlan(p: { planUsed?: PlanUsed; costUsd?: number; liveCostUsd?: number }, rate: number | null): number | null {
  return planOf(p.planUsed, "fiveHour") ?? usdToPlanPct((p.costUsd ?? 0) + (p.liveCostUsd ?? 0), rate);
}

/** The bar's short budget: "3% used of a 9% budget"; "3% used · $20 budget" or "$20 budget" without a rate. */
export function budgetShort(used: number | null, budget: number | null, max: number): string {
  if (budget !== null) return used !== null ? `${planPct(used)} used of a ${planPct(budget)} budget` : `a ${planPct(budget)} budget`;
  return used !== null ? `${planPct(used)} used · ${dollars(max)} budget` : `${dollars(max)} budget`;
}

/** One line for the seats outside the Claude budget. */
export function onPlanText(groups: [number, string][], closed: boolean): string {
  const names = groups.map(([n, ai]) => `${n} on ${ai}`);
  const subject = names.length > 2 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names.join(" and ");
  const one = groups.length === 1 && groups[0][0] === 1;
  return `${subject} ${closed ? "ran" : one ? "runs" : "run"} on your plan and ${closed ? "added" : one ? "adds" : "add"} nothing to it.`;
}

/** The long form: "Used 3% of your 5-hour window so far. It stops at its budget, about 9% (a $20 budget)." */
export function budgetSentence(used: number | null, budget: number | null, max: number, state: "live" | "claude" | "closed" | "spent" = "live"): string {
  const head = used !== null ? `Used ${planPct(used)} of your 5-hour window${state === "closed" ? "" : " so far"}. ` : "";
  const limit = { live: "It stops at its budget,", claude: "Claude stops at its budget,", closed: "The budget was", spent: "The budget is used up at" }[state];
  return `${head}${limit} ${budget !== null ? `about ${planPct(budget)} (a ${dollars(max)} budget)` : dollars(max)}.`;
}

/** A Resume step's button: "About 4% more"; "+$10" without a rate. */
export function stepLabel(usd: number, rate: number | null): string {
  const p = usdToPlanPct(usd, rate);
  return p === null ? `+${dollars(usd)}` : `About ${planPct(p)} more`;
}

/** How long since `iso`, short: "<1m", "12m", "3h", "2d". */
export function idleFor(iso: string, now = Date.now()): string {
  const m = Math.floor((now - new Date(iso).getTime()) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

/** Why a huddle stopped by itself, short: "paused: budget used". Null for a running huddle or a plain Stop. */
export function brakeLabel(h: { status: string; stopReason?: BoardHuddleLike["stopReason"] }): string | null {
  if (h.status !== "stopped" || !h.stopReason) return null;
  if (h.stopReason === "budget") return "paused: budget used";
  return h.stopReason === "messages" ? "paused: message limit" : "paused: waiting for you";
}

/** The brake dock's one line: why the huddle paused and what comes next. */
export function brakeHeadline(reason: NonNullable<BoardHuddleLike["stopReason"]>, max: number, done: boolean, rate: number | null = null): string {
  if (reason === "budget") return `Paused at its budget, ${pctAndDollars(max, rate)}. ${done ? "Work looks finished." : "Add budget to go on."}`;
  return reason === "messages" ? "Paused at the message limit. Resume if more is needed." : "Paused: many messages went by without you.";
}

/** What Resume can add to the budget, in dollars. */
export const BUDGET_STEPS = [5, 10, 20] as const;

/**
 * What to add to the budget for "+$step": the step on top of the budget, or on top of the spend when the huddle
 * already spent past its budget (a last turn can overshoot it), so every step resumes with that much left to spend.
 */
export function budgetRaise(spent: number, max: number, step: number): number {
  return Math.round((Math.max(max, spent) + step - max) * 100) / 100;
}

/** A reason put inside a sentence ("asks to close: <reason>."): without the full stops it may already end with. */
export const clause = (s: string) => s.trim().replace(/\.+$/, "");

/**
 * The timed close on the close-ask line: "Closing in 9 min" during the grace, then what still keeps it open, else
 * "Closing now" (the board's next sweep, within 30 s). Null: no timed close (an auto huddle, or Keep open pressed).
 */
export function closeCountdown(h: { closeRequest?: { closeAt?: string } | null; closeWaitsFor?: string | null }, now: number): string | null {
  const at = h.closeRequest?.closeAt ? Date.parse(h.closeRequest.closeAt) : NaN;
  if (!Number.isFinite(at)) return null;
  const left = at - now;
  if (left > 0) return `Closing in ${Math.max(1, Math.ceil(left / 60_000))} min`;
  return h.closeWaitsFor ? `Closes once nothing waits: ${h.closeWaitsFor}` : "Closing now";
}

/**
 * The budget stopped the huddle after its work was finished (a close request was open, or nothing was going on):
 * the brake dock then suggests Close, with Resume as the second choice.
 */
export function stoppedWhenDone(h: { status: string; stopReason?: BoardHuddleLike["stopReason"]; finishedAtStop?: boolean; closeRequest?: unknown }): boolean {
  return h.status === "stopped" && h.stopReason === "budget" && (!!h.closeRequest || !!h.finishedAtStop);
}

/** The quiet state, short: "idle 12m · 0 open". Null unless the huddle is quiet. */
export function quietLabel(h: BoardHuddleLike, now = Date.now()): string | null {
  if (h.status !== "live" || !h.quiet) return null;
  const open = (h.findings ?? []).filter((f) => f.status === "open").length;
  return `idle ${idleFor(h.idleSince ?? h.updatedAt, now)} · ${open} open`;
}

/** Tickets other than the host that take part (invited ticket sessions). */
export function guestTickets(h: BoardHuddleLike): string[] {
  const ids = new Set(h.invited ?? []);
  for (const p of h.participants) if (p.ticketId) ids.add(p.ticketId);
  ids.delete(h.hostTicket);
  return [...ids];
}

/** The dock's list: live first, then stopped, then closed; newest activity first within each. `limit` caps the closed ones. */
export function sortHuddles<H extends BoardHuddleLike>(list: H[], limit = 20): H[] {
  const rank = (h: H) => (h.status === "live" ? 0 : h.status === "stopped" ? 1 : 2);
  const sorted = [...list].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
  const open = sorted.filter((h) => h.status !== "closed");
  return [...open, ...sorted.filter((h) => h.status === "closed").slice(0, limit)];
}

/** Insert or replace a huddle by id (huddle.updated events). */
export function upsertHuddle<H extends { id: string }>(list: H[], h: H): H[] {
  const i = list.findIndex((x) => x.id === h.id);
  if (i < 0) return [...list, h];
  const next = list.slice();
  next[i] = h;
  return next;
}

export interface DigestEntry {
  seq: number;
  /** Sender handle, or null for a system message. */
  from: string | null;
  finding: boolean;
  text: string;
}

const DIGEST_HEAD = /^\[#(\d+)\] (?:\(system\) ?|@([\w.-]+)( \(finding\))?: ?)/;

/**
 * A huddle digest sent into a ticket's chat (see the server's huddleLine), back as entries: each starts with "[#n]"
 * at a line start, later lines are indented, escaped entry starts are unescaped. note: a leading "(N earlier…)" line.
 * brief: the pinned brief heading the digest (its indented lines, see the server's briefBlock).
 */
export function parseDigest(text: string): { entries: DigestEntry[]; note: string | null; brief: string | null } {
  const entries: DigestEntry[] = [];
  const notes: string[] = [];
  const brief: string[] = [];
  let inBrief = false;
  for (const line of text.split("\n")) {
    const m = DIGEST_HEAD.exec(line);
    if (m) {
      entries.push({ seq: Number(m[1]), from: m[2] ?? null, finding: !!m[3], text: line.slice(m[0].length) });
      continue;
    }
    const body = line.replace(/^ {4}/, "").replace(/^(\s*)\\(\[#\d+\]|\(system\))/i, "$1$2");
    const cur = entries.at(-1);
    if (cur) cur.text += `\n${body}`;
    else if (!notes.length && !brief.length && line.startsWith("Pinned brief")) inBrief = true;
    else if (inBrief && line.startsWith("    ")) brief.push(body);
    else if (line.trim()) {
      inBrief = false;
      notes.push(line.trim());
    }
  }
  for (const e of entries) e.text = e.text.replace(/^(\s*)\\(\[#\d+\]|\(system\))/i, "$1$2").trim();
  return { entries, note: notes.join(" ") || null, brief: brief.join("\n").trim() || null };
}

/** Distinct sender handles of a digest, in order ("(system)" left out). */
export const digestSenders = (entries: DigestEntry[]) => [...new Set(entries.flatMap((e) => (e.from ? [e.from] : [])))];

/** A queued message that carries huddle messages (see the server's huddleMainPrompt), and which huddle's. */
const HUDDLE_TAG = /<ckanban-context[^>]* huddle="([^"]*)"/;
interface Queued { id: string; text: string; state: "queued" | "unsent" | "held"; peer?: boolean }
export const fromHuddle = (q: Queued): boolean => !!q.peer && HUDDLE_TAG.test(q.text);

/** Messages of one huddle in the same state, shown as one box; each text without the board's own instructions. */
export interface WaitingBox { key: string; state: Queued["state"]; messages: { id: string; text: string }[] }

/** The queue's huddle messages as boxes, one per huddle and state. Inside a box they go by message number: the board puts one that couldn't be sent at the end of its queue. */
export function waitingBoxes(queued: readonly Queued[]): WaitingBox[] {
  const out = new Map<string, WaitingBox>();
  for (const q of queued) {
    const huddle = q.peer && HUDDLE_TAG.exec(q.text)?.[1];
    if (typeof huddle !== "string") continue;
    const key = `${q.state}:${huddle}`;
    const box = out.get(key) ?? { key, state: q.state, messages: [] };
    box.messages.push({ id: q.id, text: q.text.split("<ckanban-context")[0].trim() });
    out.set(key, box);
  }
  const first = (m: { text: string }) => parseDigest(m.text).entries[0]?.seq ?? 0;
  for (const box of out.values()) if (box.messages.length > 1) box.messages.sort((a, b) => first(a) - first(b));
  return [...out.values()];
}

/** One-line card preview of a digest: "@x: first message" (or "(system) …"), with "+N more" when there are others. */
export function digestPreview(text: string): string {
  const { entries } = parseDigest(text);
  const last = entries.at(-1);
  if (!last) return text;
  const more = entries.length > 1 ? ` (+${entries.length - 1} more)` : "";
  return `${last.from ? `@${last.from}: ` : ""}${last.text.split("\n")[0]}${more}`;
}

interface HandInLike {
  files: { path: string; change: "added" | "changed" | "removed" }[];
  status: "waiting" | "accepted" | "rejected" | "conflict";
  by?: string | null;
  reason?: string | null;
  conflicts?: string[];
}

const CHANGE_LABEL = { changed: "Changed", added: "Added", removed: "Removed" } as const;

/** A hand-in's files in plain words, one group per kind of change: [["Changed", ["app.txt"]], ["Added", ["logo.svg"]]]. */
export function handInGroups(files: HandInLike["files"]): [string, string[]][] {
  return (["changed", "added", "removed"] as const)
    .map((k): [string, string[]] => [CHANGE_LABEL[k], files.filter((f) => f.change === k).map((f) => f.path)])
    .filter(([, fs]) => fs.length > 0);
}

/** Where a hand-in stands, in plain words for its card. */
export function handInStatus(x: HandInLike): string {
  if (x.status === "waiting") return "Waiting for the one at the desk, a lead or you to accept or reject it";
  if (x.status === "accepted") return `Accepted by @${x.by}: the changes are in the ticket's folder`;
  if (x.status === "rejected") return `Rejected by @${x.by}${x.reason ? `: ${x.reason}` : ""}`;
  const n = x.conflicts?.length ?? 0;
  return `Not brought in: the ticket's folder also changed ${n === 1 ? "this file" : `these ${n} files`} (${(x.conflicts ?? []).join(", ")}). Nothing was changed; they redo it on a fresh copy.`;
}

/** How long a quiet huddle (nobody working, no open tag or finding) sits before the board asks "Finished?". */
export const IDLE_HUDDLE_MS = 2 * 3600_000;

/**
 * A live huddle that looks finished: quiet for IDLE_HUDDLE_MS. It then asks "Finished? Close huddle / Keep open" and
 * stops counting as live in the header. keptAt: the idleSince the user pressed Keep open at; new activity moves
 * idleSince on, so the question comes back once it goes quiet again.
 */
export function huddleIdle(
  h: { status: string; quiet?: boolean; idleSince?: string | null }, now = Date.now(), keptAt?: string | null,
): boolean {
  if (h.status !== "live" || !h.quiet || !h.idleSince) return false;
  if (keptAt && keptAt === h.idleSince) return false;
  return now - Date.parse(h.idleSince) >= IDLE_HUDDLE_MS;
}

/** A helper's mode in plain words: "tagged" joins when @mentioned, "monitor" reads every message (and costs more). */
export const MODE_LABEL = { tagged: "When @mentioned", monitor: "Reads everything" } as const;
export const modeLabel = (mode: string) => MODE_LABEL[mode as keyof typeof MODE_LABEL] ?? mode;

/** "1 huddle live": what Team's button says while one runs; undefined with none. */
export const huddlesLive = (n: number): string | undefined => (n > 0 ? `${n} ${n === 1 ? "huddle" : "huddles"} live` : undefined);

/** A roster in a few words for the proposal card: "reviewer, security, 2× QA" (short role names in capitals). */
export function rosterNames(rows: EntryLike[]): string {
  return rows.map((r) => {
    const name = (r.handle ?? r.preset ?? r.role ?? "").trim() || "custom role";
    return `${r.count && r.count > 1 ? `${r.count}× ` : ""}${name.length <= 2 ? name.toUpperCase() : name}`;
  }).join(", ");
}

/** The built-in roles that have their own default look (avatarLook.ts TEAMMATE_LOOKS). */
const LOOK_KEYS = new Set(["main", "facilitator", "reviewer", "qa", "qa-lead", "engineer", "designer", "security", "researcher", "ux-critic", "blast-radius", "breaker", "ponytail"]);
/** Words in a custom role that point at a known look ("Code reviewer": reviewer). */
const LOOK_WORDS: [RegExp, string][] = [
  [/coordinat|host/, "main"], [/facilitat/, "facilitator"], [/qa.?lead|test.?lead/, "qa-lead"], [/secur/, "security"], [/review|critic/, "reviewer"],
  [/\bqa\b|tester|testing/, "qa"], [/design/, "designer"], [/research/, "researcher"], [/ux/, "ux-critic"], [/break/, "breaker"],
  [/engineer|develop|coder|builder/, "engineer"],
];
/** The built-in role whose look a participant gets: its preset, else its handle (qa-2: qa), else words in its role; null for none. */
export function faceLookKey(p: { handle: string; role?: string | null; preset?: string | null }): string | null {
  for (const k of [p.preset, p.handle.replace(/-\d+$/, ""), handleBase(p.role ?? "")]) if (k && LOOK_KEYS.has(k)) return k;
  const role = (p.role ?? "").toLowerCase();
  for (const [re, k] of LOOK_WORDS) if (re.test(role)) return k;
  return null;
}

/** Roster churn system lines (joined, invited, back, mode switched): hidden on a phone, where they crowd the chat. */
export function rosterNoise(text: string): boolean {
  return /^@[\w-]+ (added @|invited ticket |switched to \w+ mode|is active again\.|is back and runs the huddle)/.test(text);
}

/** A hand-in on one line: "changed 3 files", with a short status once decided. */
export function handInLine(x: HandInLike): { what: string; state: string | null } {
  const n = x.files.length;
  const what = `changed ${n} file${n === 1 ? "" : "s"}`;
  const state = x.status === "accepted" ? "✓ accepted" : x.status === "rejected" ? "rejected" : x.status === "conflict" ? "not brought in" : null;
  return { what, state };
}
