/**
 * Whether the proposal card's Start work begins in a fresh chat (kept DOM-free for tests). The card no longer asks; it
 * sends the same choice the server makes when a ticket moves from Planning to work without one (PLANNING_FRESH_TOKENS
 * in rust/board/crates/runloop/src/runloop/prompt.rs): a planning chat over 50k starts the work fresh, a short or unknown one is kept.
 */

import type { Status } from "../../lib/api";

/** The parts of a ticket and a proposal this needs (structural, so the test doesn't load the API client). */
interface WithCache { session?: { cache?: { tokens: number; coldTokens?: number } | null } | null }
interface ProposalFields { title?: string; description?: string; oneSession?: boolean }

export const PLANNING_FRESH_TOKENS = 50_000;

export interface FreshDefault {
  /** Planning chat size Claude would re-read (null: not known yet). */
  tokens: number | null;
  /** Start in a fresh chat. */
  on: boolean;
}

/** From the ticket's session summary (coldTokens, else tokens). */
export function freshDefault(ticket: WithCache): FreshDefault {
  const c = ticket.session?.cache;
  const n = c ? c.coldTokens ?? c.tokens : null;
  const tokens = typeof n === "number" && Number.isFinite(n) ? n : null;
  return { tokens, on: tokens !== null && tokens > PLANNING_FRESH_TOKENS };
}

/**
 * The one update the card's Start work sends: the proposal's fields, the move to Ready and the fresh-chat choice
 * (fresh: true starts the work in a fresh chat, false keeps the planning chat) with the status the page showed
 * (saw, ticket/startOnce.ts). Without start: the fields only.
 * A small job (the proposal's oneSession) starts as one session: the main ticket does the work itself, without tasks.
 */
export function proposalPatch(p: ProposalFields, start?: { fresh: boolean; saw: Status }) {
  return {
    ...(p.title ? { title: p.title } : {}),
    ...(p.description ? { body: p.description } : {}),
    ...(start ? { status: "ready" as const, freshChat: start.fresh, sawStatus: start.saw } : {}),
    ...(start && p.oneSession ? { oneSession: true as const } : {}),
  };
}
