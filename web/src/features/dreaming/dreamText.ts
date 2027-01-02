// The Dreaming page's words: a date, what a night did, what a change is about, and what the nights used.
import { COLUMNS } from "../board/columns";
import type { DreamBoard, DreamChange, DreamDay, DreamingState, DreamStep, Suggestions } from "../../lib/api";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (d: Date, now: Date) => `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;

/** "2026-12-26" as "Sat 26 Dec" (with the year when it isn't this one). */
export function dayText(date: string, now = new Date()): string {
  const [y, m, d] = date.split("-").map(Number);
  return day(new Date(y, m - 1, d), now);
}

const clock = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
/** "Sun 27 Dec at 05:40". */
export function whenText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  return `${day(d, now)} at ${clock(d)}`;
}

export const STEP: Record<DreamStep, string> = {
  reading: "Reading what is new on the boards",
  reviewing: "Two reviewers are checking the changes",
  changing: "Making the changes",
  suggesting: "Checking which ideas are worth suggesting",
};

/** Why a night that is due isn't running. */
export const WAITING: Record<NonNullable<DreamingState["waiting"]>, string> = {
  restart: "Tonight’s run waits for the board to restart. It starts right after.",
  soon: "Tonight’s run is due and starts in a moment.",
  failed: "Tonight’s run couldn’t start. The board keeps trying.",
};

/** A whole number, or one decimal: "4%", "0.4%", "less than 0.1%". */
export const share = (percent: number): string => (percent > 0 && percent < 0.1 ? "less than 0.1%" : `${Math.round(percent * 10) / 10}%`);
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

const made = (boards: DreamBoard[]) => ({
  changes: boards.reduce((n, b) => n + b.changes.length, 0),
  tickets: boards.reduce((n, b) => n + b.tickets.length, 0),
});

/** The line under the date: what came out of the day, then what the nights read, took and used. */
export function dayLine(d: DreamDay): string {
  const last = d.nights[d.nights.length - 1];
  if (d.state === "running") return `A night is running now, since ${clock(new Date(last.at))}.`;
  if (d.state === "failed") {
    if (last.error?.code === "stopped") return "The board stopped before Dreaming was done.";
    const head = last.error?.code === "no_ai" ? "Couldn’t start" : last.error?.code === "failed" ? "Didn’t finish" : "Stopped halfway";
    return `${head}. ${last.error?.text ? sentence(last.error.text) : "The reason isn’t known."}`;
  }
  const ideas = d.nights.some((n) => n.suggestions?.ai) ? suggestedText(d.nights) : "";
  if (d.state === "idle") return ideas || "Nothing new. No AI was started.";
  const { changes, tickets } = made(d.boards);
  const got = [changes && count(changes, "change"), tickets && count(tickets, "ticket")].filter(Boolean).join(", ");
  // A second night on the same date adds to it. The boards of two nights may be the same ones, so only one night counts them.
  const read = d.nights.filter((n) => n.state === "done" || n.state === "nothing");
  const messages = read.reduce((n, x) => n + x.messages, 0);
  const minutes = Math.round(read.reduce((n, x) => n + (x.endedAt ? Date.parse(x.endedAt) - Date.parse(x.at) : 0), 0) / 60_000);
  const week = read.every((n) => n.weekPercent !== null) ? read.reduce((n, x) => n + x.weekPercent!, 0) : null;
  const did = [
    `Read ${count(messages, "message")} ${read.length === 1 ? `on ${count(read[0].boardsRead, "board")}` : `in ${read.length} nights`}`,
    minutes ? `took ${count(minutes, "minute")}` : "took less than a minute",
    ...(week ? [`used ${share(week)} of the week`] : []),
  ];
  return [`${got || "Nothing to change"}.`, read.length ? `${did.join(", ")}.` : "", ideas].filter(Boolean).join(" ");
}

/** What the day's nights did for Suggested work, and what that used beside the rest. */
function suggestedText(nights: DreamDay["nights"]): string {
  const l = nights.flatMap((n) => (n.suggestions ? [n.suggestions] : []));
  const offered = l.reduce((n, x) => n + x.offered, 0);
  const week = l.every((x) => x.weekPercent !== null || !x.ai) ? l.reduce((n, x) => n + (x.weekPercent ?? 0), 0) : 0;
  const failed = l.some((x) => x.error);
  const head = offered ? `Suggested ${count(offered, "idea")}` : failed ? "Couldn’t check the ideas for suggestions; the next night tries again" : "No new idea was worth suggesting";
  return `${head}${week ? ` (${share(week)} of the week)` : ""}.`;
}

/** The suggestions' menu: "5 of 14 started since 24 Dec". */
export function startedText({ started, offered, since }: Pick<Suggestions, "started" | "offered" | "since">, now = new Date()): string {
  const d = since ? new Date(since) : null;
  return `${started} of ${offered} started${d ? ` since ${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}` : ""}`;
}

/** The box of a running or a stopped night, over what was done before it; null: none (`dayLine` already says that a day brought nothing). */
export function dayNote(d: DreamDay, running: DreamingState["running"]): string | null {
  switch (d.state) {
    // The day may be a moment older than the running night's step.
    case "running": return `${STEP[running?.step ?? "reading"]}. What it changes shows here.`;
    case "failed": return `${made(d.boards).changes + made(d.boards).tickets ? "What was done before that is below." : "Nothing was changed."} The next night reads these messages again.`;
    default: return null;
  }
}

const NOUN: Record<Exclude<DreamChange["kind"], "rule" | "fact" | "file">, string> = {
  teammate: "Teammate", snippet: "Snippet", squad: "Squad", skill: "Skill", schedule: "Schedule", automation: "Automation", alert: "Alert rule",
};
/** What a change is about: "Memory, new rule", "AGENTS.md", "Teammate @qa-lead", "New snippet “Reply”". */
export function changeAbout({ kind, action, target }: Pick<DreamChange, "kind" | "action" | "target">): string {
  if (kind === "rule" || kind === "fact") {
    return `Memory, ${action === "added" ? `new ${kind}` : `${kind} ${action === "removed" ? "taken out" : "corrected"}`}`;
  }
  const noun = kind === "file" ? "" : NOUN[kind];
  const name = target && (kind === "file" || target.startsWith("@") ? target : `“${target}”`);
  const text = [noun, name].filter(Boolean).join(" ") || "File";
  if (action === "added") return kind === "file" ? `New file ${text}` : `New ${text[0].toLowerCase()}${text.slice(1)}`;
  return action === "removed" ? `${text}, taken out` : text;
}

/** The fold with the old and new words, and what it is called; null when the title already says all there is. */
export function changeWords(c: Pick<DreamChange, "title" | "before" | "after">): { name: string; before: string | null; after: string | null } | null {
  const plain = (t: string | null) => (t ?? "").trim().replace(/\.$/, "");
  const before = plain(c.before) ? c.before : null, after = plain(c.after) ? c.after : null;
  if (before && after) return { name: "Before and after", before, after };
  if (!before && !after || plain(before ?? after) === plain(c.title)) return null;
  return { name: before ? "What it said before" : "The new text", before, after };
}

export const noticedText = (n: { text: string; times: number; days: number }): string =>
  `${n.text} (${n.times === 1 ? "once" : `${n.times} times`}${n.days > 1 ? `, ${n.days} days` : ""})`;

/** The column a new ticket is in now, then why it was made. */
export function ticketLine(t: DreamBoard["tickets"][number]): string {
  const where = t.status ? COLUMNS.find((c) => c.id === t.status)?.label ?? "" : "Deleted since";
  return [where, t.why].filter(Boolean).map(sentence).join(" ");
}

/** What the last nights used, naming the AI; it also has words for a share that isn't known. */
export function usedText({ nights, ai, weekPercent, costUsd }: DreamingState["used"]): string {
  if (!nights || !ai) return "Nothing: no night used an AI";
  if (weekPercent !== null) return `${share(weekPercent)} of your weekly ${ai} plan`;
  const cost = costUsd === null ? "" : costUsd < 0.01 ? ", less than $0.01 at list price" : `, about $${costUsd.toFixed(2)} at list price`;
  return `${count(nights, "night")} on ${ai}${cost}. Its share of a plan isn’t known.`;
}
