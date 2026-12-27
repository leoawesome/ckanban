/**
 * The practice board's sample days of Dreaming (`<data>/dreaming/`, contracts/data-files.md): a full day, a quiet one, one
 * with nothing new, a failed one and an older one with a retry, over two boards that had something, one that didn't and
 * one that is off. As on a real night, only lines of a board's own memory are changed; everything else is a ticket.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The boards beside the bakery. Their folders are inside the practice folder. */
export const DREAM_BOARDS = [
  { slug: "flowers", name: "Flower shop", on: true },
  { slug: "recipes", name: "Recipe book", on: true },
  { slug: "stall", name: "Market stall", on: false },
];

const HOUR = 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** 05:40 `back` days ago, local time. */
function night(back: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - back);
  d.setHours(5, 40, 0, 0);
  return d;
}
const plus = (d: Date, min: number) => new Date(d.getTime() + min * 60_000).toISOString();

/** Suggested work on the bakery's Backlog: three ideas of tickets that are on the practice board. */
function sampleSuggestions(dir: string, bakery: string, id: (key: string) => string): void {
  const at = plus(night(0), 12), before = plus(night(3), 12);
  const shown = [
    ["Load older orders faster", "The order list takes 3 seconds to open once a shop has more than 500 orders.", "Medium", "cart", "Cart keeps its cakes after a reload"],
    ["Find a cake by its allergens", "Customers type “nut free” in the search, and it finds nothing today.", "Small", "don3", "Bigger text on the opening hours sign"],
    ["Say when a cake sells out", "A cake that sold out still shows a price until somebody reloads the page.", "Small", "don4", "Old prices removed from the footer"],
  ].map(([title, why, size, key, from], i) => ({ id: `practice-${i}`, ideaAt: before, title, idea: title, why, ideaWhy: why, size, note: "Seen in shop/list.js.", proof: [], at, ticketId: id(key), ticketTitle: from }));
  const past = (n: number, answer: string) => ({ id: `practice-old-${n}`, ticketId: id("cart"), title: "An older idea", size: "Small", at: before, answer, answeredAt: before, card: null });
  const log = [past(1, "started"), past(2, "no"), past(3, "started"), ...shown.map((x) => ({ id: x.id, ticketId: x.ticketId, title: x.title, size: x.size, at, answer: null, answeredAt: null, card: null }))];
  mkdirSync(join(dir, "suggest"), { recursive: true });
  writeFileSync(join(dir, "suggest", `${bakery}.json`), JSON.stringify({ version: "", until: at, shown, waiting: [], log }) + "\n");
}

export function sampleDays(home: string, bakery: string, id: (key: string) => string): void {
  const dir = join(home, "dreaming");
  mkdirSync(join(dir, "days"), { recursive: true });
  sampleSuggestions(dir, bakery, id);
  const src = (key: string, title: string, slug = bakery) => ({ slug, ticketId: id(key), title });
  const board = (slug: string | null, name: string, o: Record<string, unknown>) => ({ slug, name, shared: false, changes: [], tickets: [], noticed: [], turnedDown: [], ...o });
  const change = (n: string, kind: string, action: string, target: string | null, title: string, before: string | null, after: string | null, why: string, sources: unknown[], more = {}) =>
    ({ id: n, kind, action, target, title, before, after, why, sources, undoneAt: null, ...more });
  // An id names the day it belongs to, as the board's own do.
  const ref = (back: number, key: string) => `d_${dayOf(night(back)).replaceAll("-", "")}_${key}`;
  // What Undo needs. The two rules of the bakery are really in its memory, with their entry in its log. The other changes
  // aren't, so the page shows why Undo can't be used.
  const memory: object[] = [];
  const rule = (key: string, slug: string, text: string, why: string, undoneAt: string | null = null) => {
    const file = join(home, "profiles", slug, "learned-rules.md");
    const line = `- ${text} <!-- from @dreaming, ${dayOf(night(0))}, for all runs -->\n`;
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const after = `${before ?? ""}${line}`;
    if (!undoneAt) writeFileSync(file, after);
    memory.push({ id: ref(0, key), at: plus(night(0), 8), kind: "added", slug, edits: [{ file, role: "rules", scope: "repo", slug, before, after }], text, old: [], by: "dreaming", why, sources: [], ...(undoneAt ? { undoneAt } : {}) });
    return { how: { op: "memory", change: ref(0, key) }, undoneAt };
  };
  const read = [bakery, "flowers", "recipes"];
  const save = (back: number, nights: object[], boards: object[] = []) => {
    const date = dayOf(night(back));
    writeFileSync(join(dir, "days", `${date}.json`), JSON.stringify({ date, nights, boards, read }, null, 2) + "\n");
  };
  const ran = (back: number, state: string, min: number, messages: number, boardsRead: number, weekPercent: number | null, costUsd: number | null, error: object | null = null) =>
    ({ at: night(back).toISOString(), endedAt: plus(night(back), min), state, error, messages, boardsRead, weekPercent, costUsd });

  save(0, [ran(0, "done", 9, 131, 2, 1.1, 0.42)], [
    board(bakery, "Corner bakery", {
      changes: [
        change(ref(0, "a1"), "rule", "added", null, "Look at a page on a phone before saying it is done", null, "Look at every changed page at phone width before you say it is done.", "You asked for this after five tickets.", [src("cart", "Cart keeps its cakes after a reload"), src("don3", "Bigger text on the opening hours sign")], rule("a1", bakery, "Look at every changed page at phone width before you say it is done.", "You asked for this after five tickets.")),
        change(ref(0, "b4"), "rule", "added", null, "Prices always show the currency", null, "Write prices with the currency sign and two decimals.", "You corrected this in two tickets.", [src("don4", "Old prices removed from the footer")], rule("b4", bakery, "Write prices with the currency sign and two decimals.", "You corrected this in two tickets.", plus(night(0), 200))),
      ],
      tickets: [
        { slug: bakery, ticketId: id("dfil"), title: "Dreaming: AGENTS.md should say to open the shop before the order test", why: "Three runs lost about 10 minutes each on this.", status: "backlog" },
        { slug: bakery, ticketId: id("dpip"), title: "Dreaming: Pip should check the keyboard on a phone too", why: "A button under the keyboard was missed twice.", status: "backlog" },
        { slug: bakery, ticketId: id("gone"), title: "Dreaming: Your rule about photos should allow the new size", why: "You wrote this rule yourself, so the new wording waits for you.", status: "backlog" },
      ],
      noticed: [
        { id: "asks-if-live", text: "You ask “is it on the website?” after a ticket finishes", times: 4, days: 3 },
        { id: "shorter", text: "You ask for a shorter answer", times: 2, days: 2 },
      ],
      turnedDown: [
        { id: "n_1", title: "Always run every test before finishing", why: "It contradicts your rule to run only the tests that belong to the change.", by: "help" },
        { id: "n_2", title: "Send the printer a reminder on its own", why: "It would let a run write to someone without asking you first.", by: "board" },
        { id: "n_3", title: "The menu page needs a slower first load", why: "The ticket it names doesn't say this.", by: "proof" },
      ],
    }),
    board("flowers", "Flower shop", {
      shared: true,
      changes: [change(ref(0, "f1"), "fact", "added", null, "Where the delivery areas are kept", null, "The delivery areas are in data/areas.csv; the page reads them when it is built.", "Two runs searched for this for several minutes.", [src("wrap", "Gift wrap as an extra", "flowers")])],
      tickets: [{ slug: "flowers", ticketId: id("agnt"), title: "Dreaming: AGENTS.md should say how to start the shop on a Mac", why: "Two runs looked for the start command.", status: "backlog" }],
    }),
  ]);
  save(1, [ran(1, "nothing", 3, 24, 1, 0.3, 0.09)]);
  save(2, [ran(2, "idle", 0, 0, 0, null, null)]);
  save(3, [ran(3, "failed", 2, 0, 0, 0.1, 0.03, { code: "limit", text: "Claude reached its usage limit." })]);
  const retry = { ...ran(6, "done", 6, 88, 2, 0.8, 0.31), at: plus(night(6), 240), endedAt: plus(night(6), 246) };
  save(6, [ran(6, "failed", 1, 0, 0, null, null, { code: "stopped", text: "The board stopped while the night was running." }), retry], [
    board(bakery, "Corner bakery", {
      changes: [change(ref(6, "o1"), "fact", "added", null, "Where the cake photos are kept", null, "The cake photos are in photos/cakes, one folder for each cake.", "Four runs searched for them.", [src("don1", "Allergy icons on every cake")])],
    }),
  ]);

  mkdirSync(join(home, "learned"), { recursive: true });
  writeFileSync(join(home, "learned", "changes.json"), JSON.stringify(memory, null, 2) + "\n");

  const nights = [[6, 0.8, 0.31], [3, 0.1, 0.03], [1, 0.3, 0.09], [0, 1.1, 0.42]].map(([b, weekPercent, costUsd]) => ({ at: night(b).toISOString(), ai: "Claude", weekPercent, costUsd }));
  const next = night(0).getTime() > Date.now() ? night(0) : night(-1);
  const since = new Date(Date.now() - 200 * HOUR).toISOString();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ at: "05:40", boards: Object.fromEntries(read.map((s) => [s, since])), suggest: { [bakery]: since }, nextAt: next.toISOString(), nights }, null, 2) + "\n");
}
