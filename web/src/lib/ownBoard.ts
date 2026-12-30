// A teammate's own board ("CTO's board"): where work goes that fits no other board. It is in no list of boards; its
// tickets show everywhere (contracts/api.md, "A teammate's own board").

/** Stands for a board in the few requests a new install makes before it has one (its first teammate). */
export const NO_BOARD = "~";

/** Whether this slug is a teammate's own board: made from the teammate's permanent id, so no other board has such a one. */
export const isOwnBoard = (slug: string | null | undefined) => !!slug && /^teammate-[0-9a-f]{32}$/.test(slug);
