/** Whether a failed request was turned down by the board itself. A timeout, a gateway's page or a cut line is no answer:
 *  what was sent may have gone in. */
export const refused = (e: { status?: number; body?: unknown }): boolean => e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 408
  && typeof (e.body as { error?: unknown } | undefined)?.error === "string";
