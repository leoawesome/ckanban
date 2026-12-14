// The "Signed in to" rows on a board browser's page (mockup f-signed-out-sites, option 3 layout a): each copied site
// and each site signed in to by hand, with "Signed in", "Ends soon" or "Signed out" and what fixes it. No React, so
// tests can import it.
// The shapes it needs from lib/api (CopiedLogin, HandSignIn, LoginHealth), written out: the type check of tests runs
// without the browser's globals that lib/api uses.
interface CopiedLogin { site: string; from: string; at: string; profile?: string | null }
interface HandSignIn { site: string; at?: string; loggedOut: boolean }
interface LoginHealth { state: string; endsAt: string | null; reason: string | null; markedAt?: string | null }

export type SiteTone = "ok" | "soon" | "out";
/** What fixes a signed-out or ending site: copy it again from its Chrome profile, or sign in by hand in the window. */
export type SiteFix = { kind: "copy"; profile: string; from: string } | { kind: "hand" };
/** `removable`: a site only seen on screen (a login page its window showed), neither copied nor signed in to by hand:
 * the user can take it off the list. */
export interface SiteRow { site: string; tone: SiteTone; label: string; sub: string; fix: SiteFix | null; removable?: boolean }

const DAY = 86_400_000;

/** "copied 3 days ago", "copied today". */
function copiedAgo(iso: string, now: number): string {
  const d = Math.floor((now - new Date(iso).getTime()) / DAY);
  return Number.isNaN(d) ? "copied" : d <= 0 ? "copied today" : `copied ${d} day${d === 1 ? "" : "s"} ago`;
}

/** "ends today", "ends tomorrow", "ends in 6 days". */
export function endsIn(iso: string, now: number): string {
  const d = Math.ceil((new Date(iso).getTime() - now) / DAY);
  return d <= 0 ? "ends today" : d === 1 ? "ends tomorrow" : `ends in ${d} days`;
}

const WHY: Record<string, string> = {
  task: "a task hit its sign-in page",
  ranOut: "its login ran out",
  check: "its window shows the sign-in page",
};

/** Where a site row's "Sign in" opens the window: Google's sign-in page for Google, else the site itself. */
export function handUrl(site: string): string {
  return site === "google.com" ? "https://accounts.google.com/" : `https://${site}/`;
}

/** The rows: copied sites first, then hand sign-ins (newest first), then the site its window shows logged out when
 * that is neither. `outSite`: the site the sign-in check finds logged out now, if any. */
export function signedRows(copied: CopiedLogin[], hand: HandSignIn[], health: Record<string, LoginHealth>, outSite: string | null, now: number): SiteRow[] {
  const rows: SiteRow[] = [];
  const row = (site: string, h: LoginHealth | undefined, forcedOut: boolean, base: string, at: string | null, fix: SiteFix): SiteRow => {
    const out = forcedOut || h?.state === "out";
    const soon = !out && h?.state === "endsSoon" && !!h.endsAt;
    if (out) {
      const why = WHY[forcedOut ? "check" : h?.reason ?? "ranOut"];
      return { site, tone: "out", label: "Signed out", sub: `${at ? copiedAgo(at, now) : base} · ${why}`, fix };
    }
    if (soon) return { site, tone: "soon", label: "Ends soon", sub: `${base} · ${endsIn(h!.endsAt!, now)}`, fix };
    return { site, tone: "ok", label: "Signed in", sub: base, fix: null };
  };
  for (const c of copied) {
    const fix: SiteFix = c.profile ? { kind: "copy", profile: c.profile, from: c.from } : { kind: "hand" };
    rows.push(row(c.site, health[c.site], c.site === outSite, `copied from Chrome “${c.from}”`, c.at, fix));
  }
  for (const h of hand) {
    if (rows.some((r) => r.site === h.site)) continue;
    rows.push(row(h.site, health[h.site], h.loggedOut, "signed in by hand", null, { kind: "hand" }));
  }
  const outCovered = hand.some((h) => h.loggedOut);
  if (outSite && !outCovered && !rows.some((r) => r.site === outSite)) {
    rows.push({ site: outSite, tone: "out", label: "Signed out", sub: WHY.check, fix: { kind: "hand" }, removable: true });
  }
  return rows;
}
