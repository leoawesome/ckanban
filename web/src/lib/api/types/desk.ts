// A ticket's desk (contracts/api.md "The desk"): the block every ticket carries, who could sit there, and what an Undo
// did. No imports from the other types, so pure rules and their tests can use it.
import type { ProviderId } from "../../models";

/** A ticket's desk (contracts/api.md "The desk"): who sits there, in what state, who visits. */
export interface Desk {
  /** A teammate's name or an AI's id, no @. Null when nobody can sit here ("empty"). */
  who: string | null;
  state: "working" | "empty" | "meeting" | "back" | "pick" | "rest" | "done" | "need" | "idle";
  /** "empty": why nobody sits there. */
  for?: string;
  /** Resting: when it is back (ISO), when known. */
  restsTill?: string | null;
  /** Resting: it starts again by itself (false: the user picks who carries on). */
  byItself?: boolean;
  /** The run plan's step on now (1-based), of `steps`, with its words. */
  step?: number;
  steps?: number;
  doing?: string;
  /** Since when it is in this state. */
  since?: string | null;
  /** Visitors answering now. */
  visiting?: string[];
  meeting?: { id: string; done: number; total: number };
  /** The user's messages that wait for it. */
  held?: number;
  /** Messages that wait for a visitor at its limit. */
  heldForVisitors?: number;
  /** Undo of the last carry on is offered: who would come back. */
  undo?: { who: string; at: string };
  /** Full ticket view only: who worked and visited here, oldest first. */
  been?: { who: string; kind: "desk" | "visit"; from: string | null; to: string | null; restsTill?: string | null }[];
}

/** Someone who could take the desk over or visit it. */
export interface DeskOption {
  /** Its handle, no @. */
  who: string;
  kind: "teammate" | "ai";
  ai: ProviderId;
  aiName: string;
  modelLabel: string | null;
  canWork: boolean;
  /** Why it can't work now, in plain words. */
  why: string | null;
  /** Resting: when its credit is back (ISO), when known. */
  restsTill: string | null;
  /** How it knows this ticket. */
  knows: "started" | "worked" | "visited" | null;
  lastHere: string | null;
  visiting: boolean;
  /** At how many other open desks it sits now. */
  desks: number;
  free: boolean;
  /** It runs on the same AI as whoever sits here, so it shares that credit. */
  sameAi: boolean;
  /** What the ticket used that this one can't. */
  loses: ("chrome" | "connections")[];
}

/** GET /tickets/:id/desk/options. */
export interface DeskOptions {
  who: string;
  running: boolean;
  /** Everyone but whoever sits here: who can work first, and of those who knows the ticket. */
  options: DeskOption[];
  /** The used up credits, first back first, with who rests because of each. */
  resting: { credit: string; name: string; restsTill: string | null; who: string[] }[];
  /** The one-tap pick; null when nobody can carry on. */
  likely: string | null;
  uses: { chrome: boolean; connections: boolean };
}

/** POST /tickets/:id/desk/undo: who is back, and the files the undone one had changed. */
export interface DeskUndone { who: string; from: string; stopped: boolean; files: { path: string; how: string }[]; moreFiles: number; message: string }
