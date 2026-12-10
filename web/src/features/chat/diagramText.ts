/** Plain text checks for diagrams.ts (no page needed, so they are unit tested). */

/** True while `text` ends inside an unclosed ``` or ~~~ code block (Claude is still writing it). */
export function endsInOpenFence(text: string): boolean {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (!m) continue;
    if (!open) open = m[1];
    else if (m[1][0] === open[0] && m[1].length >= open.length && !line.trim().slice(m[1].length).trim()) open = null;
  }
  return open !== null;
}
