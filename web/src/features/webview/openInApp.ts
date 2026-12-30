// Asking for a web page in one of the board's browsers, from anywhere: kept apart from the windows that show it
// (AppBrowser.tsx), so a chat's links don't load them.

/** `browser` "": the board's default one. `sign`: the user signs in to this site ("" when they choose one), and tasks wait. Without it they look around. */
export interface InApp { browser: string; url: string | null; sign?: string }

export const OPEN = "ckanban:open-in-app";
export const openInApp = (what: InApp) => window.dispatchEvent(new CustomEvent<InApp>(OPEN, { detail: what }));

/** The Chat page on a computer has a place beside the chat (ChatPage.tsx says so while it shows). */
let beside: ((url: string) => void) | null = null;
export function placeForPages(open: (url: string) => void) {
  beside = open;
  return () => { if (beside === open) beside = null; };
}
export const opensBeside = () => !!beside;

/** A web address in the board's default browser: beside the chat where there is a place for it, else over the page. */
export const openPage = (url: string) => (beside ? beside(url) : openInApp({ browser: "", url }));
