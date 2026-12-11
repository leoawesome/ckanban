/** The entry (a chat `SessionEntry`) came before the branch point `at` (copied history): its own mark when the server
 *  knows (`copied`), else its time. */
export const before = (e: { at?: string; copied?: boolean }, at: string | undefined) => !!at && (e.copied ?? (!!e.at && e.at < at));
