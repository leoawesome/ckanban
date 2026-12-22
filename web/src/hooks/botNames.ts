import { createContext, useContext } from "react";
import type { BoardTeammates } from "../lib/api/types/teammates";

// Build once for the board. Archived owners are display-only and never enter a picker.
export function botNames(list?: BoardTeammates | null) {
  const names = new Map(list?.legacyOwners?.map(m => [m.name, m.label]));
  for (const m of list?.teammates ?? []) names.set(m.name, m.handle ?? m.name);
  return (id: string, knownOnly = false) => {
    const name = names.get(id);
    // History can outlive the teammate. Never use a routing key as a display name there.
    if (knownOnly) return name && !/^[a-f0-9]{32}$/.test(name) ? name : "";
    return name ?? (/^[a-f0-9]{32}$/.test(id) ? "unknown teammate" : id);
  };
}

export const BotNames = createContext(botNames());
export const useOwnerName = () => useContext(BotNames);
