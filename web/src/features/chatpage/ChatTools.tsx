import { createContext, type ReactNode } from "react";

/** What the page has in place of the top bar on a computer; made by app/App.tsx from the bar's own parts. */
export interface ChatTools {
  /** Plan use, Browser and ⋯, for the row under the teammates. While they aren't on screen the icon column has them (features/rail). */
  row: ReactNode;
  /** "Restart waiting", only while a restart is. */
  note: ReactNode;
}

/** The phone header belongs above all app notices, even though its controls live in Chat. */
export const PhoneChatHeader = createContext<HTMLDivElement | null>(null);
