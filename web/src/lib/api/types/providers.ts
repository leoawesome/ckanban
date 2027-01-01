import type { ProviderId } from "../../models";
import type { Handover, HandoverItem, HandoverPerson } from "./huddle";

/** One model of an AI as its pickers show it. */
export interface ProviderModel {
  id: string;
  label: string;
  /** Claude: the full id this name means today ("claude-opus-5-6"); missing while Claude Code hasn't listed its models. */
  resolved?: string;
  /** Not one of the AI's current models: pickers keep it behind "Older models". */
  older?: boolean;
  /** Effort levels this model takes. */
  efforts: string[];
  /** The AI's own default model. */
  default: boolean;
  /** The model's own default effort (Codex), when the AI says. */
  defaultEffort?: string | null;
}

/** Board features only some AIs have (the server's `Capabilities`): hide the ones an AI lacks. */
export interface ProviderCapabilities {
  contextPanel: boolean;
  /** Rewind and Fork from here: go back to before one of the user's messages. */
  rewind: boolean;
  /** Branch: copy the whole conversation into a new ticket. */
  branch: boolean;
  terminal: boolean;
  connections: boolean;
  usageMeter: boolean;
  artifacts: boolean;
  slashCommands: boolean;
  /** Reports tokens used and the window size ("X of N tokens"), without the Context panel's breakdown. */
  contextTotal: boolean;
  /** Ask aside: its chat can be copied while its run goes on. */
  aside: boolean;
  /** Has its own browser or computer use that runs can use (Claude in Chrome). */
  browser: boolean;
  /** A message sent while it works reaches it at its next step; off: only after the whole turn (Send now ends it). */
  steer: boolean;
}

/** One AI from GET /api/providers. Setup is probed in the background and kept; never an email. */
export interface ProviderInfo {
  id: ProviderId;
  /** "Claude", "Codex". */
  name: string;
  installed: boolean;
  /** The user removed it in "Your AIs": no place offers it. */
  removed?: boolean;
  /** null: the AI can't tell before a run (Claude). */
  signedIn: boolean | null;
  /** The kind of sign-in, never an email; null when unknown. */
  account: string | null;
  plan: string | null;
  models: ProviderModel[];
  /** Names of models that showed up in the last 7 days. */
  newModels?: string[];
  capabilities: ProviderCapabilities;
  /** Plan usage as last kept (Claude: GET /api/usage's answer); null when unknown. */
  usage: unknown;
}

/** An open ticket that has the AI at its desk, with no teammate that runs on it. */
export interface RemovalTicket { board: string; boardName: string | null; ticketId: string; title: string; running: boolean }

/** A teammate on the AI: it leaves the team ("delete") or moves to the next AI. */
export interface RemovalTeammate {
  id: string;
  handle: string;
  label: string;
  hidden: boolean;
  preset: "delete" | "move";
  jobs: HandoverItem[];
  desks: HandoverItem[];
  /** It starts at new desks: deleting it needs somebody else for that. */
  default: Handover["default"];
  /** Tickets it works on right now. */
  working: number;
}

/** GET ais/:ai/removal: what removing the AI changes, and what there is to choose. */
export interface AiRemoval {
  ai: ProviderId;
  name: string;
  canRemove: boolean;
  why: string | null;
  version: string;
  /** Who takes over from it. */
  next: { ai: ProviderId; name: string } | null;
  teammates: RemovalTeammate[];
  people: HandoverPerson[];
  tickets: RemovalTicket[];
  /** Quick chats that can't change AI. */
  stays: RemovalTicket[];
  /** What stops working without it (Claude). */
  claudeOnly: string[];
}

export interface AiRemoved { id: string; ai: ProviderId; name: string; at: string; instead: ProviderId; deleted: string[]; moved: string[]; tickets: number }
export interface AiRestored { ai: ProviderId; name: string; desksKept: { board: string; ticketId: string; who: string; title: string }[]; stayDeleted: string[] }
