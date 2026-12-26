import { createContext, useContext } from "react";
import type { BoardTeammates } from "../lib/api/types/teammates";

const ID = /^[a-f0-9]{32}$/;

export interface OwnerNames {
  (id: string, knownOnly?: boolean): string;
  /** This id's name isn't known because the list isn't here yet (or couldn't be loaded). The teammate needn't be gone:
   *  leave the name out, or say "The teammate". */
  waiting?: (id: string) => boolean;
}

// Build once for the board. Archived owners are display-only and never enter a picker.
export function botNames(list?: BoardTeammates | null): OwnerNames {
  const names = new Map(list?.legacyOwners?.map(m => [m.name, m.label]));
  for (const m of list?.teammates ?? []) names.set(m.name, m.handle ?? m.name);
  const name = (id: string, knownOnly = false) => {
    const name = names.get(id);
    // History can outlive the teammate. Never use a routing key as a display name there.
    if (knownOnly) return name && !ID.test(name) ? name : "";
    return name ?? (!ID.test(id) ? id : list ? "unknown teammate" : "teammate");
  };
  return Object.assign(name, { waiting: (id: string) => !list && ID.test(id) });
}

export const BotNames = createContext<OwnerNames>(botNames());
export const useOwnerName = () => useContext(BotNames);
