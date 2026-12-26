// What a reply asks of the user, for the Need me cards and the Inbox. The server answers the same for the Inbox's rows
// (rust/board/crates/data/src/index/ask.rs): change both, and their shared cases in test/fixtures/ask-line.json.

const MAX = 200;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

/** The reply's paragraphs without code blocks and quotes: bold text never crosses from one to the next. */
function blocks(md: string): string[] {
  const out: string[] = [];
  let now: string[] = [];
  let fence: string | null = null;
  const end = () => { if (now.length) out.push(now.join(" ")); now = []; };
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    const mark = line.startsWith("```") ? "`" : line.startsWith("~~~") ? "~" : null;
    if (fence) { if (mark === fence) fence = null; continue; }
    if (mark) { end(); fence = mark; continue; }
    if (!line || line.startsWith(">")) { end(); continue; }
    if (/^([-+*]|\d+[.)]|#+) /.test(line)) end();
    now.push(line);
  }
  end();
  return out;
}

/** Without links' addresses and the marks for bold, italic, code and strikethrough. */
function plain(md: string): string {
  return md.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`~]/g, "").replace(/\s+/g, " ").trim();
}

/** Three words or more; Chinese and the like have no spaces, so two of their letters count as a word. */
function longEnough(s: string): boolean {
  const cjk = [...s].filter((c) => CJK.test(c)).length;
  return s.split(" ").length + Math.floor(cjk / 2) >= 4 || (!cjk && s.split(" ").length >= 3);
}

/** The bold texts of one paragraph, with a "?" or ":" that follows right after the bold. */
function bolds(block: string): string[] {
  const c = [...block];
  const out: string[] = [];
  /** Past the code that starts at i, or past its marks when it never ends. */
  const code = (i: number): number => {
    let n = 0;
    while (c[i + n] === "`") n++;
    for (let j = i + n; j < c.length;) {
      if (c[j] !== "`") { j++; continue; }
      let m = 0;
      while (c[j + m] === "`") m++;
      j += m;
      if (m === n) return j;
    }
    return i + n;
  };
  const pair = (i: number) => (c[i] === "*" || c[i] === "_") && c[i + 1] === c[i];
  // A mark that never closes isn't tried again, so a long reply full of stars stays quick.
  let open = "";
  for (let i = 0; i < c.length;) {
    if (c[i] === "\\") { i += 2; continue; }
    if (c[i] === "`") { i = code(i); continue; }
    if (!pair(i) || open.includes(c[i]) || c[i + 2] === undefined || c[i + 2] === " ") { i++; continue; }
    let j = i + 2;
    while (j < c.length && !(pair(j) && c[j] === c[i] && c[j - 1] !== " ")) j = c[j] === "\\" ? j + 2 : c[j] === "`" ? code(j) : j + 1;
    if (j >= c.length) { open += c[i]; i += 2; continue; }
    const text = c.slice(i + 2, j).join("");
    while (c[j] === c[i]) j++;
    out.push(plain(text) + (/[?？:：]/.test(c[j] ?? "") ? c[j] : ""));
    i = j;
  }
  return out;
}

/**
 * The bold sentence of a reply that says what the user must do: the last one that is a question, else the last one.
 * Left out: code blocks, quotes, bold under three words and labels ("What I need:"). null when nothing fits.
 */
export function askLine(md: string): string | null {
  const all = blocks(md).flatMap(bolds).filter((s) => longEnough(s) && !/[:：]$/.test(s));
  const ask = all.filter((s) => /[?？][)"'”’\]）」]*$/.test(s)).pop() ?? all.pop();
  if (!ask) return null;
  const letters = [...ask];
  return letters.length > MAX ? `${letters.slice(0, MAX - 1).join("").trim()}…` : ask;
}
