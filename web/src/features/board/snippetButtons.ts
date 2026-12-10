// Pure rules for the phone's saved prompt buttons (chat/SnippetButtons.tsx); no React, no DOM, so tests import it.

/** The snippets switched to "Show as button", in the list's order. Older snippets without the field are off. */
export const buttonSnippets = <T extends { button?: boolean }>(list: T[] | null): T[] => (list ?? []).filter((s) => s.button === true);

/** A snippet's button label: its name with dashes as spaces ("run-the-tests" reads "run the tests"). */
export const buttonLabel = (s: { name: string }) => s.name.replace(/-/g, " ");
