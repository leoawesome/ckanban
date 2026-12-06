/** Finding file paths in chat text, so the ones that exist can be opened with a tap (FileLinks.tsx). */

const SEG = "[\\p{L}\\p{N}_@+.-]+";
const CODE_PATH = new RegExp(`^(?:~/|/|\\./)?${SEG}(?:/${SEG})*$`, "u");
const EXT = /\.[\p{L}\p{N}]{1,8}$/u;
/** In prose a path needs a folder and an extension: "notes/plan.md", "/Users/me/a.txt", "~/x/y.json". */
const TEXT_PATH = /(?<![\p{L}\p{N}_@+./~:-])((?:~\/|\/|\.\/)?(?:[\p{L}\p{N}_@+.-]+\/)+[\p{L}\p{N}_@+-][\p{L}\p{N}_@+.-]*\.[\p{L}\p{N}]{1,8})(?![\p{L}\p{N}_@+/-])/gu;

/**
 * The path an inline code span holds, or null. A long path Claude wrapped inside the backticks comes back as one
 * ("docs/plan-\nfinal.md" is "docs/plan-final.md"); text with other spaces is a command, not a path.
 */
export function codePath(code: string): string | null {
  const s = code.trim().replace(/([/-])\s+/g, "$1");
  if (!s || s.length > 400 || /\s/.test(s) || s.includes("://")) return null;
  if (!CODE_PATH.test(s) || s.startsWith("-") || /^\.+$/.test(s)) return null;
  if (!s.includes("/") && !EXT.test(s)) return null;
  if (s.endsWith("/")) return null;
  return s;
}

/** Paths in a run of prose, with where they are. */
export function textPaths(text: string): { at: number; path: string }[] {
  if (!text.includes("/")) return [];
  return [...text.matchAll(TEXT_PATH)].map((m) => ({ at: m.index!, path: m[1] }));
}

/** Tools whose step label argument is one file path (the server's `tool_label` takes their `file_path`). */
const PATH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit"]);
/** The server cuts a label's argument at this many UTF-16 units, with no "…" (rust `tool_label`). */
export const LABEL_ARG_MAX = 120;

/**
 * A step label whose argument is one path ("Read: /tmp/a/b/shot.png"), split so a closed row can shorten the folders
 * and keep the file name whole: { lead: "Read: ", dir: "/tmp/a/b/", file: "shot.png" }. Only for tools that take a
 * file path (Read, Edit, Write…), and never when the server cut the argument (its end isn't the file name then). Null
 * for any other label (a command, a search, a path with spaces, a bare file name), which then cuts at the end as usual.
 */
export function splitPathLabel(label: string): { lead: string; dir: string; file: string } | null {
  const m = /^([^\s:]{1,40}): (\S+)$/.exec(label);
  if (!m || !PATH_TOOLS.has(m[1]) || m[2].includes("://")) return null;
  const path = m[2];
  if (path.length >= LABEL_ARG_MAX) return null;
  const cut = path.lastIndexOf("/", path.length - 2);
  if (cut < 0) return null;
  return { lead: `${m[1]}: `, dir: path.slice(0, cut + 1), file: path.slice(cut + 1) };
}

/** How many letters of a file name's end stay next to its type when even the name is cut ("a31de…46701.jpg"). */
const KEPT_END = 5;

/**
 * A file name split so a row too narrow for all of it cuts its middle and keeps its end and type:
 * "a31de214adcff7862bc9f7dfefa46701.jpg" is { stem: "a31de214adcff7862bc9f7dfefa", tail: "46701.jpg" }. A short name
 * (nothing worth cutting before that end) is all stem, with an empty tail.
 */
export function splitFileName(file: string): { stem: string; tail: string } {
  const ext = EXT.exec(file)?.[0] ?? "";
  const keep = ext.length + KEPT_END;
  if (ext.length === file.length || file.length <= keep + 3) return { stem: file, tail: "" };
  return { stem: file.slice(0, file.length - keep), tail: file.slice(file.length - keep) };
}
