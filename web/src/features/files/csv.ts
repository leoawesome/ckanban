// Keep the DOM and memory bounded even for a single enormous row or cell.
// Count beyond the preview without storing rows, stopping before a huge file ties up the reader.
export const MAX_ROWS = 200, MAX_COLUMNS = 50;
export const SCAN_CHUNK = 65_536;
const MAX_CELL = 1000, MAX_CHARS = 5_000_000;
export interface Csv {
  rows: string[][];
  sep: string;
  quotedCells: Set<number>;
  columns: number;
  count: number | null;
  numeric: boolean[];
}

// Yield between chunks so the reader can paint and a file switch can cancel a long scan.
function* delimiter(text: string, start: number) {
  const counts = new Map([[",", 0], [";", 0], ["\t", 0]]);
  let quoted = false, first = true, pause = SCAN_CHUNK;
  for (let i = start, n = 0; i < text.length && n < MAX_CHARS; n++) {
    if (n >= pause) { yield; pause += SCAN_CHUNK; }
    const c = text[i];
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    if (quoted) {
      if (c === '"') {
        if (text[i] === '"') { i++; n++; }
        else quoted = false;
      }
    } else if (c === "\n" || c === "\r") break;
    else if (counts.has(c)) {
      counts.set(c, counts.get(c)! + 1);
      first = true;
    } else {
      quoted = first && c === '"';
      first = false;
    }
  }
  const [sep, hits] = [...counts].sort((a, b) => b[1] - a[1])[0];
  return hits ? sep : null;
}

export function* readCsv(text: string, tsv: boolean): Generator<void, Csv | null> {
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  const sep = tsv ? "\t" : yield* delimiter(text, i);
  if (!sep) return null;
  const rows: string[][] = [];
  const quotedCells = new Set<number>();
  let row: string[] = [], cell = "", length = 0, column = 0, columns = 0, total = 0;
  let quoted = false, first = true, n = 0, rowStart = i;
  function finishCell() {
    if (total <= MAX_ROWS && column < MAX_COLUMNS) row.push(cell);
    column++;
    first = true;
    cell = "";
    length = 0;
  }
  function finishRow() {
    finishCell();
    columns = Math.max(columns, column);
    if (total <= MAX_ROWS) { rows.push(row); row = []; }
    total++;
    column = 0;
    rowStart = i;
  }
  let pause = SCAN_CHUNK;
  while (i < text.length && n < MAX_CHARS) {
    if (n >= pause) { yield; pause += SCAN_CHUNK; }
    const start = i, c = text[i];
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
    n++;
    if (quoted) {
      if (c === '"') {
        if (text[i] !== '"') { quoted = false; continue; }
        i++; n++;
      }
    } else if (first && c === '"') {
      if (total <= MAX_ROWS && column < MAX_COLUMNS) quotedCells.add(total * MAX_COLUMNS + column);
      quoted = true;
      first = false;
      continue;
    } else if (c === sep) {
      finishCell();
      continue;
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i] === "\n") { i++; n++; }
      finishRow();
      if (total === 1 && columns === 1) return null;
      continue;
    }
    first = false;
    if (total <= MAX_ROWS && column < MAX_COLUMNS) {
      if (length < MAX_CELL) cell += c === '"' ? c : text.slice(start, i);
      else if (length === MAX_CELL) cell += "…";
      length++;
    }
  }
  const cut = i < text.length;
  if (quoted && !cut) return null;
  if (i > rowStart && (!cut || total <= MAX_ROWS)) finishRow();
  if (!rows.length || rows[0].length < 2) return null;
  const width = Math.min(columns, MAX_COLUMNS);
  for (const cells of rows) while (cells.length < width) cells.push("");
  const data = rows.slice(1);
  const numeric = rows[0].map((_, j) => {
    const values = data.map(r => r[j].trim()).filter(Boolean);
    return values.length > 0 && values.every(v => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v));
  });
  return { rows, sep, quotedCells, columns, count: cut ? null : total - 1, numeric };
}
