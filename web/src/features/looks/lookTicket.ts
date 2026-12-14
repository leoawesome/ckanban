// Tickets that ask Claude to make or change a look (contracts/looks.md "Asking Claude for a look"). Pure, so it is
// unit tested (lookTicket.test.ts). The ticket's text is the whole brief its run gets: read the guide, write the look
// into the run's own outputs folder (`<outputs>/look/`), install it with the board tool `install_look`, touch nothing
// else. A line "Look folder: `<id>`" in the text ties the ticket to its look, so the Looks list can show "Claude is
// making it" under Yours and link the row to the ticket.

/** A look ticket's kind: a new look, a change the user asked for, or what's new in the kit added to a look. */
export type LookTicketKind = "make" | "change" | "update";

export interface LookTicketInput {
  kind: LookTicketKind;
  /** The look's folder name (its id). */
  id: string;
  /** The look's name, for a change or update. */
  name?: string;
  /** What the user asked for, in their words (make and change). */
  words?: string;
  /** Where the guide and the looks folder are (`GET /api/looks`). */
  guide: string;
  folder: string;
  /** The board's kit version. */
  kit: number;
  /** update: the look's kit now and what each newer kit added. */
  lookKit?: number;
  news?: { kit: number; text: string }[];
}

/** The tag every look ticket carries (the Looks list asks the board for open tickets with it). */
export const LOOK_TAG = "look";
const MAX_WORDS = 600;
const MAX_TITLE = 80;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** A look's name as the ticket shows it: one line, no backticks, so it can't end its quote or add a line of its own. */
const shownName = (s: string) => cut(oneLine(s).replace(/`/g, "'"), 60);

/** A look id from the user's words: lowercase a-z and 0-9 joined by "-", at most 32, not one of `taken`. */
export function lookIdFrom(words: string, taken: Iterable<string>): string {
  const base = oneLine(words).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").filter((w) => !["a", "an", "the", "where", "with", "of"].includes(w))
    .slice(0, 4).join("-").slice(0, 32).replace(/-+$/, "") || "my-look";
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const id = `${base.slice(0, 28)}-${n}`;
    if (!used.has(id)) return id;
  }
  return `${base.slice(0, 20)}-${Date.now().toString(36)}`;
}

/** The ticket's title. */
export function lookTicketTitle(t: Pick<LookTicketInput, "kind" | "words" | "name" | "news">): string {
  const words = oneLine(t.words ?? "");
  if (t.kind === "make") return cut(`Make a look: ${words || "a new look"}`, MAX_TITLE);
  if (t.kind === "change") return cut(`Change the look ${shownName(t.name ?? "")}: ${words}`, MAX_TITLE);
  return cut(`Add what's new for looks to ${t.name ? shownName(t.name) : "a look"}`, MAX_TITLE);
}

/** The ticket's text: everything its run needs, and nothing that lets it do more than write this one look. */
export function lookTicketBody(t: LookTicketInput): string {
  const words = (t.words ?? "").trim().slice(0, MAX_WORDS);
  const mine = `${t.folder}/${t.id}/`;
  const name = shownName(t.name ?? t.id);
  const lines: string[] = [];
  if (t.kind === "make") {
    lines.push("Make a new look for this board, as the user describes it:", "", quote(words || "Something fun that still shows the board clearly."), "");
  } else if (t.kind === "change") {
    lines.push(`Change the look \`${name}\` as the user asks:`, "", quote(words), "");
  } else {
    const news = (t.news ?? []).filter((n) => n.kit > (t.lookKit ?? 1));
    lines.push(`The look \`${name}\` was written for look kit ${t.lookKit ?? 1}; this board has kit ${t.kit}. Add what the newer kits offer, where it fits this look, and keep its look and feel:`, "");
    for (const n of news) lines.push(`- Kit ${n.kit}: ${oneLine(n.text)}`);
    lines.push("");
  }
  lines.push(`Look folder: \`${t.id}\``, "");
  lines.push(
    "A look is another way to draw the board, made of two files. How to do it:",
    "",
    `1. Read the guide for looks first: ${t.guide} (the board keeps it current). It says what the board sends a look, what a look may ask for, and what it can't do.`,
  );
  if (t.kind === "make") {
    lines.push(`2. Write the look into your outputs folder, in a folder named \`look\`: \`look/look.json\` and \`look/index.html\`, nothing else in that folder. Set \`"kit": ${t.kit}\` and a short name and description in look.json.`);
  } else {
    lines.push(`2. Copy the look's two files from ${mine} into your outputs folder, in a folder named \`look\` (\`look/look.json\` and \`look/index.html\`, nothing else), and make the change there. Don't edit ${mine} itself.${t.kind === "update" ? ` Set \`"kit": ${t.kit}\` in look.json.` : ""}`);
  }
  lines.push(
    "3. Follow the guide's rules: everything inline in index.html (at most 2 MB, pictures as data: URLs or the ones the board sends), nothing from the internet, works at phone width and on a computer, light and dark from the board's colours, reduced motion, real buttons for everything tappable.",
    `4. Install it with the board tool \`install_look\` (id \`${t.id}\`${t.kind === "make" ? "" : ", replace: true"}). It checks the look and puts it in the looks folder; if it refuses, fix what it says and call it again.`,
    `5. Change nothing else: not the project folder, not other looks${t.kind === "make" ? "" : " (only this one)"}, not the board's data or settings. No copy of the folder, version history or pull request is needed for this.`,
    `6. In your result, say in a sentence or two what the look shows, and that the user can open Looks in the top bar and press Use${t.kind === "make" ? "" : " (the board shows the new version the next time the look loads)"}.`,
  );
  return lines.join("\n");
}

function quote(words: string): string {
  return words.split("\n").map((l) => `> ${l}`).join("\n");
}

/** The look a ticket is about, from its "Look folder" line; null for any other ticket. */
export function lookOfTicket(t: { body?: string; tags?: string[] }): { id: string; kind: LookTicketKind } | null {
  if (!t.tags?.includes(LOOK_TAG)) return null;
  const m = /^Look folder: `([a-z0-9][a-z0-9_-]{0,47})`$/m.exec(t.body ?? "");
  if (!m) return null;
  const body = t.body ?? "";
  const kind: LookTicketKind = body.startsWith("Make a new look") ? "make" : body.startsWith("Change the look") ? "change" : "update";
  return { id: m[1], kind };
}

/** What each kit newer than a look's added: the update notice's text. */
export function newsFor(lookKit: number | null, news: { kit: number; text: string }[]): { kit: number; text: string }[] {
  return news.filter((n) => n.kit > (lookKit ?? 1));
}

/** A news line for the notice: the kit's text without its "(Month Year):" date. */
export function newsLine(text: string): string {
  const t = oneLine(text).replace(/^\([^)]*\):?\s*/, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
}
