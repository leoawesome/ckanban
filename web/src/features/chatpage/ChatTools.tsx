import type { ReactNode } from "react";

/** What the page has in place of the top bar on a computer; made by app/App.tsx from the bar's own parts. */
export interface ChatTools {
  /** Inbox, plan use and ⋯, for the row under the teammates. */
  row: ReactNode;
  /** Inbox and ⋯ as icons, for a narrow window. */
  corner: ReactNode;
  /** "Restart waiting", only while a restart is. */
  note: ReactNode;
}

/** The bottom left corner beside the dock. Its box is the whole window, clicks go through, so a menu can use all the height. */
export const ChatCorner = ({ children }: { children: ReactNode }) => <div className="chatp-corner">{children}</div>;
