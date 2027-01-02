import type { ActivityKind, ActivityPage, ActivityRow, AlwaysOk, WorkingItem } from "../../lib/api";

export const filters = { all: "All", look: "Look around", finished: "Finished", sent: "Sent", scheduled: "Scheduled", learned: "Learned" };
export type Filter = keyof typeof filters;
export const day = (at: string) => new Date(at).toDateString();
export const time = (at: string) => new Date(at).toTimeString().slice(0, 5);
export function heading(date: string) {
  const today = new Date();
  if (today.toDateString() === date) return "Today";
  today.setDate(today.getDate() - 1);
  return today.toDateString() === date ? "Yesterday" : new Date(date).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
}
export interface Line { id: string; date: string; row: ActivityRow; rounds?: ActivityRow[] }
export interface Block { id: number; lines: Line[]; height?: number; version: number }
const earlier = (a: ActivityRow, b: ActivityRow) => a.at > b.at || (a.at === b.at && a.key > b.key);

// Several round keys and the eventual ticket row can point at the same card.
// Sent messages open in place and keep their own keys.
const cardId = (board: string, id: string) => "card:" + board + "/" + id;
function lineId(row: ActivityRow) {
  if (row.open.to === "ticket") return cardId(row.open.board, row.open.id);
  return row.fold ? day(row.at) + "/" + row.fold : row.key;
}

// The page keeps this index while a ticket, Dreaming or a chat covers it. Insert into a small
// sorted block so replacing a ticket or extending yesterday's fold never regroups the whole list.
let generation = 0;
export class HistoryList {
  readonly generation = ++generation;
  blocks: Block[] = [];
  private seen = new Map<string, ActivityRow>();
  private groups = new Map<string, Line>();
  private serial = 0;
  open = new Set<string>();
  top = 0;
  showAll = false;
  working?: WorkingItem[];
  needsYou = new Set<string>();
  rules: AlwaysOk[] | null = null;
  before: string | null = null;
  loaded = false;
  missing: ActivityKind[] = [];
  constructor(readonly kind: Filter = "all") {}

  updateNeedsYou(items: WorkingItem[]) {
    const next = new Set<string>();
    for (const item of items) {
      if (item.state === "needs_you" && item.id) next.add(cardId(item.profile, item.id));
    }
    if (next.size === this.needsYou.size && [...next].every(id => this.needsYou.has(id))) return false;
    this.needsYou = next;
    return true;
  }

  hasNewActivity(page: ActivityPage) {
    return page.rows.some(r => {
      const prev = this.seen.get(r.key);
      if (prev) return r.at > prev.at;
      const card = r.open.to === "ticket" && this.groups.get(lineId(r));
      return !card || earlier(r, card.row);
    });
  }
  private block(row: ActivityRow) {
    let lo = 0, hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (earlier(this.blocks[mid].lines.at(-1)!.row, row)) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(lo, this.blocks.length - 1);
  }
  private remove(line: Line) {
    const i = this.block(line.row);
    const b = this.blocks[i];
    b.lines.splice(b.lines.indexOf(line), 1);
    b.version++;
    if (!b.lines.length) this.blocks.splice(i, 1);
  }
  private insert(line: Line) {
    if (!this.blocks.length) this.blocks.push({ id: ++this.serial, lines: [line], version: 0 });
    else {
      const i = this.block(line.row);
      const b = this.blocks[i];
      const at = b.lines.findIndex(l => earlier(line.row, l.row));
      b.lines.splice(at < 0 ? b.lines.length : at, 0, line);
      b.version++;
      if (b.lines.length > 48) this.blocks.splice(i + 1, 0, { id: ++this.serial, lines: b.lines.splice(24), version: 0 });
    }
  }
  merge(page: ActivityPage, older = false) {
    // If more than a page arrived since the last poll, resume paging at the gap.
    if (!this.loaded || older || (page.before && !page.rows.some(r => this.seen.get(r.key)?.at === r.at))) this.before = page.before;
    this.loaded = true;
    this.missing = [...new Set([...this.missing, ...page.missing])];
    for (const row of page.rows) {
      const prev = this.seen.get(row.key);
      if (prev && (prev.at > row.at || JSON.stringify(prev) === JSON.stringify(row))) continue;
      const date = day(row.at);
      const id = lineId(row);
      // A deleted ticket can also turn a previously linked round into an inline row.
      if (prev && lineId(prev) !== id) {
        const old = this.groups.get(lineId(prev))!;
        this.remove(old);
        this.groups.delete(old.id);
      }
      let line = this.groups.get(id);
      if (line && row.fold) {
        const rounds = line.rounds!;
        if (prev && lineId(prev) === id) rounds.splice(rounds.indexOf(prev), 1);
        const i = rounds.findIndex(r => earlier(row, r));
        rounds.splice(i < 0 ? rounds.length : i, 0, row);
        if (rounds[0] !== line.row) {
          this.remove(line);
          line.row = rounds[0];
          this.insert(line);
        } else this.blocks[this.block(line.row)].version++;
      } else {
        if (line) {
          if (earlier(line.row, row)) continue;
          this.remove(line);
          this.seen.delete(line.row.key);
        }
        line = { id, date, row, rounds: row.fold ? [row] : undefined };
        this.groups.set(id, line);
        this.insert(line);
      }
      this.seen.set(row.key, row);
    }
  }
}
