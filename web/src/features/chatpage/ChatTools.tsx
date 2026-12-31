import type { ReactNode } from "react";

/** What the page has in place of the top bar on a computer; made by app/App.tsx from the bar's own parts. */
export interface ChatTools {
  /** Inbox, plan use, Browser and ⋯, for the row under the teammates. While they aren't on screen the icon column has them (features/rail). */
  row: ReactNode;
  /** "Restart waiting", only while a restart is. */
  note: ReactNode;
}
