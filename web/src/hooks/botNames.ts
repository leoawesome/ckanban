import { createContext, useContext } from "react";
import type { BoardTeammates } from "../lib/api/types/teammates";
import { AI_NAMES, type ProviderId } from "../lib/models";

const ID = /^[a-f0-9]{32}$/;

export interface OwnerNames {
  (id: string, knownOnly?: boolean): string;
  /** This id's name isn't known because the list isn't here yet (or couldn't be loaded). The teammate needn't be gone:
   *  leave the name out, or say "The teammate". */
  waiting?: (id: string) => boolean;
  /** The plain name of a deleted teammate, for its old work; undefined: it isn't deleted. */
  deleted?: (id: string) => string | undefined;
}

// Build once for the board. Archived owners are display-only and never enter a picker.
// `removed`: the AIs the user removed; what such an AI wrote itself (no teammate) counts as deleted until it is added back.
export function botNames(list?: BoardTeammates | null, removed: ProviderId[] = []): OwnerNames {
  const names = new Map(list?.legacyOwners?.map(m => [m.name, m.deleted ? m.handle ?? m.label : m.label]));
  const gone = new Map(list?.legacyOwners?.flatMap(m => m.deleted ? [[m.name, m.label]] : []));
  for (const m of list?.teammates ?? []) names.set(m.name, m.handle ?? m.name);
  for (const ai of removed) if (!names.has(ai)) gone.set(ai, AI_NAMES[ai]);
  const name = (id: string, knownOnly = false) => {
    const name = names.get(id);
    // History can outlive the teammate. Never use a routing key as a display name there.
    if (knownOnly) return name && !ID.test(name) ? name : "";
    return name ?? (!ID.test(id) ? id : list ? "unknown teammate" : "teammate");
  };
  return Object.assign(name, { waiting: (id: string) => !list && ID.test(id), deleted: (id: string) => gone.get(id) });
}

/** Who wrote something: "@qa", or the plain name of a deleted teammate, which nobody can call any more. */
export const authorName = (names: OwnerNames, id: string): string => names.deleted?.(id) ?? `@${names(id)}`;

export const BotNames = createContext<OwnerNames>(botNames());
export const useOwnerName = () => useContext(BotNames);
/** Whether this teammate was deleted (hidden ones aren't). */
export const useDeleted = (id: string | null | undefined): boolean => useOwnerName().deleted?.(id ?? "") !== undefined;
