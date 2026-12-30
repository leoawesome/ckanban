/** Finding file paths in chat text, so the ones that exist can be opened with a tap (FileLinks.tsx). */

const SEG = "[\\p{L}\\p{N}_@+.-]+";
const CODE_PATH = new RegExp(`^(?:~/|/|\\./)?${SEG}(?:/${SEG})*/?$`, "u");
const EXT = /\.[\p{L}\p{N}]{1,8}$/u;
/** In prose a path needs a folder and an extension: "notes/plan.md", "/Users/me/a.txt", "~/x/y.json". */
const TEXT_PATH = /(?<![\p{L}\p{N}_@+./~:-])((?:~\/|\/|\.\/)?(?:[\p{L}\p{N}_@+.-]+\/)+[\p{L}\p{N}_@+-][\p{L}\p{N}_@+.-]*\.[\p{L}\p{N}]{1,8})(?![\p{L}\p{N}_@+/-])/gu;
/** A full address without a file ending is a folder or a file like "~/bin/tidy": two parts, or one under "~". */
const FULL_PATH = /(?<![\p{L}\p{N}_@+./~:-])((?:~|\/[\p{L}\p{N}_@+.-]+)(?:\/[\p{L}\p{N}_@+.-]+)*\/[\p{L}\p{N}_@+.-]*[\p{L}\p{N}_@+-]\/?)(?![\p{L}\p{N}_@+/-])/gu;

/**
 * The path an inline code span holds, or null. A long path Claude wrapped inside the backticks comes back as one
 * ("docs/plan-\nfinal.md" is "docs/plan-final.md"); text with other spaces is a command, not a path.
 */
export function codePath(code: string): string | null {
  const s = code.trim().replace(/([/-])\s+/g, "$1");
  if (!s || s.length > 400 || /\s/.test(s) || s.includes("://")) return null;
  if (!CODE_PATH.test(s) || s.startsWith("-") || /^\.+$/.test(s)) return null;
  if (!s.includes("/") && !EXT.test(s)) return null;
  return s;
}

/** Paths in a run of prose, with where they are. */
export function textPaths(text: string): { at: number; path: string }[] {
  if (!text.includes("/")) return [];
  const files = [...text.matchAll(TEXT_PATH)].map((m) => ({ at: m.index!, path: m[1] }));
  const full = [...text.matchAll(FULL_PATH)].map((m) => ({ at: m.index!, path: m[1] }));
  return [...files, ...full.filter((f) => !files.some((x) => x.at < f.at + f.path.length && f.at < x.at + x.path.length))].sort((a, b) => a.at - b.at);
}

/** A file name on its own in prose: "cost.md", not a part of a path, an address or a mail address. */
const BARE_NAME = /(?<![\p{L}\p{N}_@+./~:-])([\p{L}\p{N}_+-][\p{L}\p{N}_+.-]*\.[\p{L}\p{N}]{1,8})(?![\p{L}\p{N}_@+/-]|\.[\p{L}\p{N}])/gu;

/**
 * Files a run of prose names, with where they are. Without `names`: paths with a folder, as in every message. With it
 * ("Try this"): also the bare names in that list, each with the path it stands for, and none inside a command.
 */
export function fileSpots(text: string, names?: ReadonlyMap<string, string>): { at: number; written: string; path: string }[] {
  const paths = textPaths(text).map((m) => ({ ...m, written: m.path }));
  if (!names) return paths;
  const bare = [...text.matchAll(BARE_NAME)].flatMap((m) => {
    const path = names.get(m[1]);
    return path ? [{ at: m.index!, written: m[1], path }] : [];
  });
  return [...paths, ...bare].sort((a, b) => a.at - b.at).filter((m) => !inCommand(text.slice(0, m.at)));
}

/** Programs an AI writes out as a command in a sentence, without backticks. */
const COMMAND = /(?:^|[\s("'])(?:curl|wget|git|gh|npx|npm|pnpm|yarn|bunx?|python3?|node|cargo|ssh|scp|brew|docker|bash|sh)\s(?:[^.;:,]|[.:,](?=\S))*$/;

/** Whether the words just before something are a command it belongs to: "Run curl -fsSL " but not "Run bun test. Then open ". */
export const inCommand = (before: string): boolean => COMMAND.test(before);

/**
 * The files a bare name in "Try this" may open: a name exactly one file has, among the ticket's outputs and what that
 * run changed (never a deleted one). An output opens by its full place, so a file of the same name in the project isn't
 * opened instead.
 */
export function namedFiles(outputs: readonly { name: string }[], outputDir: string | undefined, changed: readonly { path: string; change: string }[] = []): Map<string, string> {
  const byName = new Map<string, string | null>();
  const add = (path: string, opens: string) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    byName.set(name, byName.has(name) ? null : opens);
  };
  for (const f of outputs) add(f.name, outputDir ? `${outputDir}/${f.name}` : f.name);
  for (const f of changed) if (f.change !== "deleted") add(f.path, f.path);
  return new Map([...byName].filter((e): e is [string, string] => e[1] !== null));
}

/** The files the run behind a "Try this" changed: the run that ended with it (both are written as it ends). */
export function changedWith<F>(at: string, runs: readonly { endedAt: string; files?: F }[]): F | undefined {
  const gap = (r: { endedAt: string }) => Math.abs(Date.parse(r.endedAt) - Date.parse(at));
  const near = runs.filter((r) => gap(r) <= 120_000).sort((a, b) => gap(a) - gap(b))[0];
  return near?.files;
}

/** Tools whose step label argument is one file path (the server's `tool_label` takes their `file_path`). */
const PATH_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit"]);

/**
 * A step label whose argument is one path ("Read: /tmp/a/b/shot.png"), split so a closed row can shorten the folders
 * and keep the file name whole: { lead: "Read: ", dir: "/tmp/a/b/", file: "shot.png" }. Only for tools that take a
 * file path (Read, Edit, Write…), where the whole argument is the path, spaces and all. The server shortens a long path at its beginning ("…/src/a.ts"), so its end is always the file name. Null
 * for any other label (a command, a search, a web address, a bare file name), which then cuts at the end as usual.
 */
export function splitPathLabel(label: string): { lead: string; dir: string; file: string } | null {
  const m = /^([^\s:]{1,40}): (\S.*)$/.exec(label);
  if (!m || !PATH_TOOLS.has(m[1]) || m[2].includes("://")) return null;
  const path = m[2];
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
