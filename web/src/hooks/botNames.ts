import { createContext, useContext } from "react";
import type { BoardTeammates } from "../lib/api/types/teammates";

// Build once for the board. Archived owners are display-only and never enter a picker.
export function botNames(list?: BoardTeammates | null) {
  const names = new Map(list?.legacyOwners?.map(m => [m.name, m.label]));
  for (const m of list?.teammates ?? []) names.set(m.name, m.handle ?? m.name);
  return (id: string) => names.get(id) ?? (/^[a-f0-9]{32}$/.test(id) ? "unknown bot" : id);
}

export const BotNames = createContext(botNames());
export const useOwnerName = () => useContext(BotNames);
