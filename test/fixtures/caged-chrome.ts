/**
 * The start of a line in a test's stand-in for Chrome that runs the real one. On a Mac it runs in a cage: a page that
 * tries to open another app (a `mailto:` link opened Leo's Mail 20 times on 2026-12-27) ends Chrome at once, so nothing
 * opens on this screen and the test fails. Chrome can't start its own sandbox inside another, hence the flag: only for
 * the tests' own pages.
 */
const CAGE = "(version 1)(allow default)(deny lsopen (with send-signal SIGKILL))(deny appleevent-send)";

export const cagedChrome = (chrome: string) =>
  process.platform === "darwin" ? `exec /usr/bin/sandbox-exec -p '${CAGE}' "${chrome}" --no-sandbox` : `exec "${chrome}"`;
