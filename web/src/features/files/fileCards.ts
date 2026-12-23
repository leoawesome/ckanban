/** The fields used here of api.ts's SessionEntry and OutputFile (kept DOM-free so the root typecheck and tests can import it). */
interface Entry { uuid: string; at: string; role: "user" | "assistant"; kind: string; peer?: unknown; text?: string }
interface OutFile { name: string; updatedAt: string }

const NO_SKIP: ReadonlySet<string> = new Set();
/** A feature's "Where we are" files in its main ticket's outputs (src/board/feature.ts statusFiles). */
export const STATUS_FILES: ReadonlySet<string> = new Set(["status.json", "status.md"]);
/** The AI's own notes in the outputs folder: never the result, so replies leave them out (Outputs still lists them). */
const OWN_NOTES: ReadonlySet<string> = new Set(["notes.md", "saved-changes.md"]);

/** A picture send_file put in the chat: the file's own name on a board picture (rust sessions/markers.rs sent_file_text). */
const SENT_PICTURE = /^!\[([^\]\n]+)\]\(\/api\/attachments\/[0-9a-f]{32}\.\w+\)$/gm;
const hasStatusPair = (files: readonly { name: string }[]) => [...STATUS_FILES].every((n) => files.some((f) => f.name === n));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Which reply each output file belongs to, for the file cards under replies. A turn runs from one incoming message
 * (the user's, a board prompt or another ticket's) to the next; a file last written during a turn goes under that
 * turn's last Claude reply. File times are reliable where paths in the reply text are not (Claude names files in
 * many ways, or not at all), and a file written again later moves to the newer reply. Mockups have their own chips.
 * Files older than the first loaded entry are left out: their reply isn't on screen. skip: names never listed (a
 * main ticket's status files, which "Where we are" already pins at the top and the board rewrites at every update).
 * Also left out: the AI's own notes, status.md with status.json when both are there (a lone status.md is the AI's own
 * file), and a picture the same turn already showed with send_file, unless it changed since.
 */
export function filesByReply<F extends OutFile>(entries: Entry[], files: F[], skip: ReadonlySet<string> = NO_SKIP): Map<string, F[]> {
  const out = new Map<string, F[]>();
  const turns: { from: string; reply: string | null; sent: Map<string, string> }[] = [];
  for (const e of entries) {
    if (e.role === "user" && e.kind !== "tool") turns.push({ from: e.at, reply: null, sent: new Map() });
    else if (e.role === "assistant" && e.kind === "text" && !e.peer && turns.length) {
      const turn = turns[turns.length - 1];
      turn.reply = e.uuid;
      if (e.text?.includes("](/api/attachments/")) for (const m of e.text.matchAll(SENT_PICTURE)) turn.sent.set(m[1], e.at);
    }
  }
  const pair = hasStatusPair(files);
  const sentNames = new Set(turns.flatMap((t) => [...t.sent.keys()]));
  // How many files have a sent picture's name: with two, the chat can't tell which one was shown.
  const sharing = new Map<string, number>();
  if (sentNames.size) for (const f of files) if (sentNames.has(nameOf(f.name))) sharing.set(nameOf(f.name), (sharing.get(nameOf(f.name)) ?? 0) + 1);
  for (const f of files) {
    if (f.name.startsWith("mockups/") || skip.has(f.name) || OWN_NOTES.has(f.name) || (pair && STATUS_FILES.has(f.name))) continue;
    let i = turns.length - 1;
    while (i >= 0 && f.updatedAt < turns[i].from) i--;
    const reply = i >= 0 ? turns[i].reply : null;
    if (!reply) continue;
    const sentAt = turns[i].sent.get(nameOf(f.name));
    if (sentAt && f.updatedAt <= sentAt && sharing.get(nameOf(f.name)) === 1) continue;
    const list = out.get(reply);
    if (list) list.push(f);
    else out.set(reply, [f]);
  }
  for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Kinds of files under a reply, in the order they show (then other files, then pictures). */
const KINDS: { one: string; is: RegExp }[] = [
  { one: "PDF", is: /\.pdf$/i },
  { one: "page", is: /\.html?$/i },
  { one: "document", is: /\.(docx?|pages|odt|rtf|md|markdown|txt)$/i },
  { one: "table", is: /\.(xlsx?|numbers|ods|csv|tsv)$/i },
  { one: "slide deck", is: /\.(pptx?|key|odp)$/i },
];
const PICTURE = { one: "picture", is: /\.(png|jpe?g|gif|webp)$/i };
const OTHER = { one: "other file" };
/** Logs are working files, whatever their type. */
const LOGS = /(^|\/)logs?\//i;
const REPORT_NAME = /^(report|summary|result|readme|findings)\b/i;

/**
 * A picture bigger than this shows as a row, not a thumbnail: the board has no small copies, so a thumbnail loads the
 * whole file.
 */
export const THUMB_MAX_BYTES = 8 * 1024 * 1024;

/** A picture the board's own browser saved while an AI worked ("kanban-2026-12-14T13-04-09-526Z.png"), at the top level. */
export const isAutoPicture = (name: string) => /^[a-z0-9-]+-\d{4}-\d\d-\d\dT[\d-]+Z\.png$/.test(name);

const kindOf = (name: string): number => {
  if (PICTURE.is.test(name)) return KINDS.length + 1;
  const k = LOGS.test(name) ? -1 : KINDS.findIndex((x) => x.is.test(name));
  return k < 0 ? KINDS.length : k;
};

/** A picture (the last of the results in Outputs). */
export const isPicture = (name: string) => PICTURE.is.test(name);

/**
 * The files that can be the work's result: a kind this file knows or a picture, but not a log, the AI's own notes, or
 * the status.md the board writes beside status.json (a lone status.md is the AI's own file).
 */
export function resultFiles<F extends { name: string }>(files: readonly F[]): F[] {
  const pair = hasStatusPair(files);
  return files.filter(({ name }) => kindOf(name) !== KINDS.length && !LOGS.test(name) && !OWN_NOTES.has(name) && !(pair && STATUS_FILES.has(name)));
}

/** A reply's files as they show: rows (results, then other files) and the pictures for the row of thumbnails. */
export function arrangeFiles<F extends { name: string; size: number }>(files: readonly F[], broken: (f: F) => boolean = () => false): { rows: F[]; pictures: F[] } {
  const rows: { f: F; rank: number }[] = [];
  const pictures: F[] = [];
  for (const f of files) {
    const kind = kindOf(f.name);
    if (kind > KINDS.length && f.size <= THUMB_MAX_BYTES && !broken(f)) pictures.push(f);
    else rows.push({ f, rank: kind * 2 + (REPORT_NAME.test(nameOf(f.name)) ? 0 : 1) });
  }
  // Array.sort keeps the order of equals, so files of a kind stay by name.
  rows.sort((a, b) => a.rank - b.rank);
  pictures.sort((a, b) => Number(isAutoPicture(a.name)) - Number(isAutoPicture(b.name)));
  return { rows: rows.map((r) => r.f), pictures };
}

/** What a fold of files holds: "1 PDF, 1 page, 2 pictures". */
export function filesInWords(files: readonly { name: string }[]): string {
  const counts = new Map<number, number>();
  for (const f of files) counts.set(kindOf(f.name), (counts.get(kindOf(f.name)) ?? 0) + 1);
  if (counts.size === 1 && counts.has(KINDS.length)) return `${files.length} ${files.length === 1 ? "file" : "files"}`;
  // Results first, then pictures, and "other files" as the last words.
  const order = [...KINDS.map((_, i) => i), KINDS.length + 1, KINDS.length];
  return order.filter((k) => counts.has(k)).map((k) => {
    const { one } = [...KINDS, OTHER, PICTURE][k];
    return `${counts.get(k)} ${one}${counts.get(k) === 1 ? "" : "s"}`;
  }).join(", ");
}
