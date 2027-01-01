import { expect, test } from "bun:test";
import type { ChatEntry, ChatNews, PageChat, PageTicket } from "../../lib/api";
import { dividerLabel } from "../chat/chatTurns";
import { byBoard, chatRows, firstNews, foldable, newestRows, newReply, oneLine, rowTime, sinceFresh, ticketPlaces, splitReplies, stepsParts, withoutIds } from "./chatRows";

const NOW = Date.parse("2026-12-26T15:00:00Z");
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
const news = (uuid: string, what: ChatNews["what"], ticketId: string, min = 5): ChatNews => ({ uuid, at: at(min), kind: "news", what, board: "shop", ticketId, title: ticketId, text: "" });
const reply = (uuid: string, tickets: string[], min = 10): ChatEntry => ({ uuid, at: at(min), kind: "reply", text: "Done.", tickets: tickets.map((t) => ({ board: "shop", ticketId: t, title: t })), saved: null });

test("news in a row stands together and names each ticket once, where its newest news stands", () => {
  const rows = chatRows([reply("r", ["a"]), news("1", "asks", "a"), news("2", "ready", "b"), news("3", "ready", "a")], NOW);
  expect(rows.map((r) => [r.kind, r.tickets.map((t) => t.id)])).toEqual([["reply", ["a"]], ["news", ["b", "a"]]]);
  expect(rows[0].layout.divider).toBeTruthy();
});

test("a message between two lines of news keeps them apart", () => {
  const said: ChatEntry = { uuid: "u", at: at(4), kind: "user", text: "ok" };
  expect(chatRows([news("1", "asks", "a"), said, news("2", "ready", "a", 3)], NOW).map((r) => r.kind)).toEqual(["news", "user", "news"]);
});

test("a ticket shows its state once: a reply its news follows leaves it out, an older place keeps only its name", () => {
  const said: ChatEntry = { uuid: "u", at: at(4), kind: "user", text: "ok" };
  const rows = chatRows([reply("r", ["a", "b"]), news("1", "asks", "a"), said, news("2", "ready", "a", 3)], NOW);
  const place = ticketPlaces(rows);
  expect([place("shop/a", 0), place("shop/b", 0), place("shop/a", 1), place("shop/a", 3)]).toEqual(["none", "now", "name", "now"]);
  // A message in between keeps the name under the reply.
  expect(ticketPlaces(chatRows([reply("r", ["a"]), said, news("2", "ready", "a", 3)], NOW))("shop/a", 0)).toBe("name");
  // Around a search's hit: the chat goes on below and names it again there.
  expect(ticketPlaces(chatRows([reply("r", ["a"])], NOW), new Set(["shop/a"]))("shop/a", 0)).toBe("name");
});

test("only a ticket's last row is its newest one", () => {
  const at = newestRows(chatRows([reply("r", ["a", "b"]), news("n", "ready", "a")], NOW));
  expect([at.get("shop/a"), at.get("shop/b")]).toEqual(["n", "r"]);
});

test("each ticket in the news keeps what its newest line said, and when", () => {
  const [row] = chatRows([news("1", "asks", "a", 9), news("2", "done", "b", 8), news("3", "ready", "a", 7)], NOW);
  expect(row.tickets.map((t) => [t.id, t.news?.what, t.news?.at])).toEqual([["b", "done", at(8)], ["a", "ready", at(7)]]);
});

test("short messages stand between the steps, where they were said", () => {
  expect(stepsParts(["a", "b", "c"], [{ at: 0, text: "First" }, { at: 2, text: "Then" }, { at: 2, text: "And" }])).toEqual([{ said: "First" }, { from: 0, steps: ["a", "b"] }, { said: "Then" }, { said: "And" }, { from: 2, steps: ["c"] }]);
  expect(stepsParts(["a"], [{ at: 9, text: "Late" }])).toEqual([{ from: 0, steps: ["a"] }, { said: "Late" }]);
  expect(stepsParts(["a"], [])).toEqual([{ from: 0, steps: ["a"] }]);
});

test("suggested answers leave the text, at most three, also cut off or broken", () => {
  expect(splitReplies('Shall I?\n<ckanban-replies>["Yes","No","No"," Later ","Never"]</ckanban-replies>')).toEqual({ text: "Shall I?", replies: ["Yes", "No", "Later"] });
  expect(splitReplies("Shall I?\n<ckanban-replies>oops</ckanban-replies>")).toEqual({ text: "Shall I?", replies: [] });
  expect(splitReplies('Shall I?\n<ckanban-replies>["Ye')).toEqual({ text: "Shall I?", replies: [] });
  expect(splitReplies("Plain")).toEqual({ text: "Plain", replies: [] });
});

test("one line of a reply carries nothing the board hides", () => {
  expect(oneLine('All done.\nCKANBAN_RESULT: {"status":"done"')).toBe("All done.");
  expect(oneLine('Shall I? <ckanban-replies>["Yes"')).toBe("Shall I?");
});

test("the ids after ticket names stay out of Copy and one-line views, also cut off", () => {
  expect(withoutIds("**Cake menu** (t_20261220_menu) waits.\nRose boxes (t_20261221_rose)")).toBe("**Cake menu** waits.\nRose boxes");
  expect(withoutIds("See t_20261220_menu (today)")).toBe("See t_20261220_menu (today)");
  expect(oneLine("Started **Cake menu** (t_20261220_menu) on Bakery.")).toBe("Started Cake menu on Bakery.");
  for (const cut of ["", "t", "t_", "t_2026", "t_20261220_me"]) expect(oneLine(`Started Cake menu (${cut}`)).toBe("Started Cake menu");
  expect(oneLine("…Cake menu (t_2026…")).toBe("…Cake menu…");
  expect(oneLine("Open until 14:00 (today")).toBe("Open until 14:00 (today");
});

const local = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).toISOString();
const MORNING = new Date(2026, 11, 27, 8, 0).getTime();
const line = (uuid: string, when: string): ChatNews => ({ ...news(uuid, "ready", uuid), at: when });

test("the time over the board's lines is the first one's, and a group breaks at midnight", () => {
  const rows = chatRows([reply("r", []), line("1", local(26, 23, 5)), line("2", local(27, 0, 40)), line("3", local(27, 1, 20))].map((e, i) => i ? e : { ...e, at: local(26, 21, 0) }), MORNING);
  expect(rows.map((r) => [r.kind, r.layout.divider])).toEqual([
    ["reply", dividerLabel(local(26, 21, 0), MORNING)],
    ["news", dividerLabel(local(26, 23, 5), MORNING)],
    ["news", dividerLabel(local(27, 0, 40), MORNING)],
  ]);
  expect(rows[1].layout.divider).toStartWith("Yesterday ");
  expect(rows[2].tickets.map((t) => t.id)).toEqual(["2", "3"]);
  // Also as the chat's first row.
  expect(chatRows([line("2", local(27, 0, 40)), line("3", local(27, 3, 20))], MORNING)[0].layout.divider).toBe(dividerLabel(local(27, 0, 40), MORNING));
});

test("the first news after the last look: the board's lines only, and none while it may lie in older messages", () => {
  const seen = local(26, 22, 45);
  const said: ChatEntry = { uuid: "u", at: local(26, 22, 50), kind: "user", text: "Good night" };
  const list = [line("1", local(26, 21, 0)), said, line("2", local(26, 23, 5)), line("3", local(27, 1, 0))];
  expect(firstNews(list, seen, false)).toBe("2");
  expect(firstNews(list, null, true)).toBeNull();
  expect(firstNews(list, local(27, 1, 0), true)).toBeNull();
  // Everything that is loaded came after the look: more may stand above.
  expect(firstNews(list.slice(2), seen, false)).toBeNull();
  expect(firstNews(list.slice(2), seen, true)).toBe("2");
});

test("the New line cuts a row of news, with the first new one's time in place of a time line", () => {
  const list = [line("1", local(26, 21, 0)), line("2", local(26, 21, 5)), line("3", local(26, 21, 10)), line("4", local(26, 23, 5)), line("5", local(26, 23, 6)), line("6", local(26, 23, 7))];
  const rows = chatRows(list, MORNING, "4");
  expect(rows.map((r) => [r.tickets.map((t) => t.id), r.layout.divider])).toEqual([
    [["1", "2", "3"], dividerLabel(local(26, 21, 0), MORNING)],
    [["4", "5", "6"], `New · ${dividerLabel(local(26, 23, 5), MORNING)}`],
  ]);
  expect(chatRows(list, MORNING, null)).toHaveLength(1);
});

test("a teammate's reply after the last look is new; his own message, the board's line and an older board's chat aren't", () => {
  const chat = (from: "you" | "teammate" | "board", seenAt?: string | null) => ({ last: { at: at(5), from, text: "Two names." }, seenAt });
  expect(newReply(chat("teammate", at(6)))).toBe(true);
  expect(newReply(chat("teammate", null))).toBe(true);
  expect(newReply(chat("teammate", at(4)))).toBe(false);
  expect(newReply(chat("teammate"))).toBe(false);
  expect(newReply(chat("you", at(6)))).toBe(false);
  expect(newReply(chat("board", null))).toBe(false);
  expect(newReply({ last: null, seenAt: null })).toBe(false);
});

test("a line that a ticket asks in another teammate's chat is a row, and no news", () => {
  const list = [news("1", "asking", "a", 5), news("2", "ready", "b", 4)];
  expect(firstNews([reply("r", [], 20), ...list], at(10), true)).toBe("2");
  expect(firstNews([reply("r", [], 20), list[0]], at(10), true)).toBeNull();
  expect(chatRows([list[0]], NOW)[0].tickets.map((t) => t.id)).toEqual(["a"]);
});

const started = (id: string, min: number, more: object = {}): ChatEntry => ({ uuid: `fresh-${id}`, at: at(min), kind: "fresh", id, undo: false, ...more });
const askedBy = (uuid: string, min: number, state: "away" | "back", ended: number | null): ChatEntry =>
  ({ uuid, at: at(min), kind: "asked", from: { bot: "m", label: "Mira" }, board: "shop", chat: uuid, text: "?", state, ended: ended === null ? null : at(ended) });

test("after a fresh start only what stands below its newest line shows, and all of it on demand", () => {
  const entries = [reply("a", [], 60), started("one", 50), reply("b", [], 40), started("two", 30), reply("c", [], 20)];
  const uuids = (l: ChatEntry[]) => l.map((e) => e.uuid);
  expect(uuids(sinceFresh(entries, false).shown)).toEqual(["fresh-two", "c"]);
  expect(uuids(sinceFresh(entries, true).shown)).toEqual(uuids(entries));
  expect(uuids(sinceFresh(entries, false).behind)).toEqual(["a", "fresh-one", "b"]);
  // One that waits its turn hides nothing yet.
  expect(uuids(sinceFresh([reply("a", []), started("one", 1, { queued: true })], false).shown)).toEqual(["a", "fresh-one"]);
});

test("an exchange that goes on, or ended after the fresh start, stands below the line", () => {
  const entries = [askedBy("over", 60, "back", 50), askedBy("later", 45, "back", 10), askedBy("away", 40, "away", null), started("one", 30)];
  expect(sinceFresh(entries, false).shown.map((e) => e.uuid)).toEqual(["fresh-one", "later", "away"]);
});

test("what the user has to answer is never folded", () => {
  const t = (more: object) => ({ state: "done", ...more }) as PageTicket;
  expect([{ state: "asks" }, { state: "stuck" }, { state: "working", answer: { id: "q" } }].map((x) => foldable(t(x)))).toEqual([false, false, false]);
  expect([{}, { state: "check" }, { state: "working" }].map((x) => foldable(t(x)))).toEqual([true, true, true]);
});

test("a row's time: the clock today, the weekday for six days, then the date, with the year once that day came round again", () => {
  const now = new Date(2027, 0, 5, 9, 0);
  const time = (...d: [number, number, number, number?, number?]) => rowTime(new Date(...d).toISOString(), now);
  expect([time(2027, 0, 5, 0, 5), time(2027, 0, 4, 23, 59), time(2026, 11, 30, 0, 1)]).toEqual(["00:05", "Mon", "Wed"]);
  // Over New Year, the seventh day and later: no year, since only one 28 Dec can be meant.
  expect([time(2026, 11, 29, 23, 59), time(2026, 11, 28), time(2026, 0, 6)]).toEqual(["29 Dec", "28 Dec", "6 Jan"]);
  expect([time(2026, 0, 5, 23, 0), time(2025, 11, 28), rowTime("nonsense", now)]).toEqual(["5 Jan 2026", "28 Dec 2025", ""]);
  // Later in the same year.
  expect(rowTime(new Date(2027, 2, 9).toISOString(), new Date(2027, 10, 9))).toBe("9 Mar");
  expect(rowTime(new Date(2028, 1, 29).toISOString(), new Date(2029, 1, 28))).toBe("29 Feb");
});

test("teammates stand under their home boards in the list's order, those without one last; the board tells groups apart", () => {
  const c = (label: string, slug?: string, name = slug) => ({ label, homeBoard: slug ? { slug, name } : null }) as PageChat;
  const groups = (l: PageChat[]) => byBoard(l).map((g) => [g.name, g.chats.map((x) => x.label).join(" ")]);
  expect(groups([c("Rosa"), c("Wren", "shop", "Flower shop"), c("Moss", "east", "Bakery"), c("Otto"), c("Olive", "shop", "Flower shop"), c("Ivy", "west", "Bakery")]))
    .toEqual([["Flower shop", "Wren Olive"], ["Bakery", "Moss"], ["Bakery", "Ivy"], ["No home board", "Rosa Otto"]]);
  expect(groups([c("Rosa"), c("Otto")])).toEqual([[null, "Rosa Otto"]]);
  expect(groups([c("Wren", "shop")])).toEqual([["shop", "Wren"]]);
  expect(groups([])).toEqual([]);
});
