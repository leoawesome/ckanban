/** The computer the board runs on, as the daemon reports it (`host` of GET /api/version): "mac" until it answers. */
export type Host = "mac" | "linux";

let host: Host = "mac";

/** Set once the version answer arrives (App), before the state that re-renders the page. */
export function setHost(h: Host | undefined): void {
  if (h === "mac" || h === "linux") host = h;
}

export function hostKind(): Host {
  return host;
}

/** What to call the board's computer in text the user reads: "Mac" on a Mac, "computer" elsewhere. */
export function machine(): string {
  return host === "mac" ? "Mac" : "computer";
}

/** Where files are shown: "Finder" on a Mac, "folder" elsewhere ("Show in Finder" / "Show in folder"). */
export function fileApp(): string {
  return host === "mac" ? "Finder" : "folder";
}
