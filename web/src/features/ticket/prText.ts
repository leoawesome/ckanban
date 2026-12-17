/** Mirrors PrCheck/PrStatus in src/core/types.ts. No imports, so tests can load this file. */
export interface PrCheck {
  name: string;
  state: "pass" | "fail" | "pending" | "skipped";
  url: string | null;
  at: string | null;
}

export interface PrStatus {
  url: string;
  number: number | null;
  state: "OPEN" | "MERGED" | "CLOSED" | null;
  checks: PrCheck[];
  failing: number;
  pending: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  conflicts: boolean;
  mergeStateStatus: string | null;
  /** The branch it merges into; missing on statuses cached before the board read it. */
  base?: string | null;
  reviewDecision: string | null;
  comments: number;
  fetchedAt: string;
  /** The PR's head commit (gh headRefOid); missing on statuses cached before the board read it. */
  head?: string | null;
}

/** The board's automatic "send the failed checks to Claude" for the ticket's current PR (Ticket.prAutoFix). */
export interface PrAutoFix {
  url: string;
  /** Automatic sends for this PR (a manual Try again doesn't count). */
  tries: number;
  /** Head commit of the last send, automatic or manual. */
  sentHead: string | null;
  sentAt: string | null;
}

/** How many times the board sends failed checks to Claude by itself before the card asks the user. */
export const AUTO_FIX_TRIES = 2;


/** One of a ticket's PRs (Ticket.prs), with its last known state and target branch. */
export interface TicketPr {
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED" | null;
  base?: string | null;
}

/** The ticket's PRs, oldest first; an old ticket's prUrl is its only one. Same rule as ticketPrs in src/board/prs.ts. */
export function ticketPrs(t: { prs?: TicketPr[] | null; prUrl: string | null; pr?: PrStatus | null }): TicketPr[] {
  if (t.prs?.length) return t.prs;
  if (!t.prUrl) return [];
  const cached = currentPr(t);
  return [{ url: t.prUrl, state: cached?.state ?? null, base: cached?.base ?? null }];
}

/** "#37601" from a PR's URL. */
export function prNumber(url: string): string {
  return `#${url.replace(/\/+$/, "").split("/").pop()}`;
}

/** The repo name of a GitHub (or GitLab-style) PR URL: "respond-io" from github.com/respond-io/respond-io/pull/1. */
export function prRepo(url: string): string {
  const m = url.match(/^https?:\/\/[^/]+\/[^/]+\/([^/]+)\//);
  return m ? m[1] : "";
}

/** The state as the panel says it, or null when it isn't known yet. */
export function prStateWord(state: TicketPr["state"]): string | null {
  return state === "OPEN" ? "Open" : state === "MERGED" ? "Merged" : state === "CLOSED" ? "Closed" : null;
}

/** The PR list's folded line: "5 · 2 open". PRs not checked yet count as open. */
export function prSummary(prs: TicketPr[]): string {
  const open = prs.filter((p) => p.state !== "MERGED" && p.state !== "CLOSED").length;
  return `${prs.length} · ${open} open`;
}

/** The ticket's cached PR status, if it belongs to its current PR. */
export function currentPr(t: { pr?: PrStatus | null; prUrl: string | null }): PrStatus | null {
  return t.pr && t.prUrl && t.pr.url === t.prUrl ? t.pr : null;
}

/** Why Merge & done is disabled, or null. Same rules as mergeBlock in src/runs/prstatus.ts (the server re-checks). */
export function mergeBlock(pr: PrStatus | null | undefined): string | null {
  if (!pr) return "PR status not loaded yet";
  if (pr.state !== "OPEN") return pr.state === "MERGED" ? "PR is already merged" : pr.state === "CLOSED" ? "PR is closed" : "PR state unknown";
  if (pr.conflicts) return "PR has conflicts with the base branch";
  if (pr.failing) return `${pr.failing} ${pr.failing === 1 ? "check" : "checks"} failing`;
  if (pr.pending) return "Checks are still running";
  if (pr.mergeable !== "MERGEABLE") return "GitHub has not confirmed the PR is mergeable yet";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "A reviewer requested changes";
  return null;
}

const REVIEW: Record<string, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

export function reviewText(decision: string | null): string {
  return decision ? REVIEW[decision] ?? decision.charAt(0) + decision.slice(1).toLowerCase().replace(/_/g, " ") : "No review required";
}

/** A Review ticket's open PR with failing checks: what the card's row and the ticket's red bar say. */
export interface FailingChecks {
  number: number | null;
  names: string[];
}

type ChecksTicket = {
  status: string; pr?: PrStatus | null; prUrl: string | null; running?: boolean;
  familyWorking?: number; prAutoFix?: PrAutoFix | null;
};

/** The open, current PR's failing checks, whatever the ticket is doing; null when there are none. */
function openFailing(t: ChecksTicket): FailingChecks | null {
  const pr = currentPr(t);
  if (!pr || pr.state !== "OPEN" || !pr.failing) return null;
  return { number: pr.number, names: pr.checks.filter((c) => c.state === "fail").map((c) => c.name) };
}

/**
 * The failing checks "Try again" sends to Claude, or null when there is nothing to send: only a ticket in Review (the
 * board only watches those PRs), not running, whose current PR is open and has at least one failed check. Tickets
 * without a PR (no git, no GitHub) never get one.
 */
export function failingChecksOf(t: ChecksTicket): FailingChecks | null {
  if (t.status !== "review" || t.running) return null;
  return openFailing(t);
}

/**
 * What the card's row and the ticket's bar show for failed checks:
 * - fixing: the board's own try is running ("Claude is fixing it (try 1 of 2)"), no button;
 * - onIt: another run or a task of the feature is on it, or the board is about to send (it sends within minutes), no button;
 * - retry: the board's tries ran out, or Claude finished without pushing a new commit: the red chip and Try again.
 * Null when the checks pass, there is no open PR, or the ticket isn't in Review or working.
 */
export type ChecksState =
  | { kind: "fixing"; f: FailingChecks; attempt: number }
  | { kind: "onIt"; f: FailingChecks }
  | { kind: "retry"; f: FailingChecks; triedOut: boolean };

export function checksStateOf(t: ChecksTicket): ChecksState | null {
  const working = !!t.running || (t.familyWorking ?? 0) > 0;
  // A run on a Review ticket moves its card to In progress until it ends.
  if (t.status !== "review" && !(working && t.status === "in_progress")) return null;
  const f = openFailing(t);
  if (!f) return null;
  const pr = currentPr(t)!;
  const fix = t.prAutoFix && t.prAutoFix.url === pr.url ? t.prAutoFix : null;
  const tries = fix?.tries ?? 0;
  // A status cached before the board read the head commit can't tell a new push from the old one.
  const sentThisHead = !!fix?.sentHead && !!pr.head && fix.sentHead === pr.head;
  if (t.running && sentThisHead && tries > 0) return { kind: "fixing", f, attempt: Math.min(tries, AUTO_FIX_TRIES) };
  if (working) return { kind: "onIt", f };
  if (tries < AUTO_FIX_TRIES && !sentThisHead) return { kind: "onIt", f };
  return { kind: "retry", f, triedOut: tries >= AUTO_FIX_TRIES };
}

/** The quiet line: "1 check failed. Claude is fixing it (try 1 of 2)." or "2 checks failed. Claude is on it." */
export function checksQuietLine(s: ChecksState): string {
  const head = `${failingChipText(s.f)}.`;
  return s.kind === "fixing" ? `${head} Your teammate is fixing it (try ${s.attempt} of ${AUTO_FIX_TRIES}).` : `${head} Your teammate is on it.`;
}

/** The note beside Try again once the board's tries ran out: "Claude tried twice and the check still fails." */
export function triedOutNote(f: FailingChecks): string {
  return Math.max(f.names.length, 1) === 1 ? "Your teammate tried twice and the check still fails." : "Your teammate tried twice and the checks still fail.";
}

/** The card's chip: "1 check failed", "3 checks failed". */
export function failingChipText(f: FailingChecks): string {
  const n = Math.max(f.names.length, 1);
  return `${n} ${n === 1 ? "check" : "checks"} failed`;
}

/** The ticket's red bar: "2 checks failed on PR #412: test, lint". */
export function failingLine(f: FailingChecks): string {
  const on = f.number != null ? ` on PR #${f.number}` : "";
  return f.names.length ? `${failingChipText(f)}${on}: ${f.names.join(", ")}` : `${failingChipText(f)}${on}`;
}
