import { expect, test } from "bun:test";
import type { ChatEntry, ChatNews } from "../../lib/api";
import { chatRows, newestRows, newsText, oneLine, splitReplies, withoutIds } from "./chatRows";

const NOW = Date.parse("2026-12-26T15:00:00Z");
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
const news = (uuid: string, what: ChatNews["what"], ticketId: string, min = 5): ChatNews => ({ uuid, at: at(min), kind: "news", what, board: "shop", ticketId, title: ticketId, text: "" });
const reply = (uuid: string, tickets: string[], min = 10): ChatEntry => ({ uuid, at: at(min), kind: "reply", text: "Done.", tickets: tickets.map((t) => ({ board: "shop", ticketId: t, title: t })), saved: null });

test("news in a row is one line that names each ticket once, where its newest news stands", () => {
  const rows = chatRows([reply("r", ["a"]), news("1", "asks", "a"), news("2", "ready", "b"), news("3", "ready", "a")], NOW);
  expect(rows.map((r) => [r.kind, r.tickets.map((t) => t.id)])).toEqual([["reply", ["a"]], ["news", ["b", "a"]]]);
  expect(rows[0].layout.divider).toBeTruthy();
});

test("a message between two lines of news keeps them apart", () => {
  const said: ChatEntry = { uuid: "u", at: at(4), kind: "user", text: "ok" };
  expect(chatRows([news("1", "asks", "a"), said, news("2", "ready", "a", 3)], NOW).map((r) => r.kind)).toEqual(["news", "user", "news"]);
});

test("only a ticket's last row is its newest one", () => {
  const at = newestRows(chatRows([reply("r", ["a", "b"]), news("n", "ready", "a")], NOW));
  expect([at.get("shop/a"), at.get("shop/b")]).toEqual(["n", "r"]);
});

test("what the news says counts tickets, by the newest line of each", () => {
  expect(newsText([news("1", "ready", "a")])).toBe("A ticket is ready to check.");
  expect(newsText([news("1", "asks", "a"), news("2", "ready", "a")])).toBe("A ticket is ready to check.");
  expect(newsText([news("1", "asks", "a"), news("2", "asks", "b"), news("3", "asks", "a")])).toBe("2 tickets have a question for you.");
  expect(newsText([news("1", "asks", "a"), news("2", "done", "b")])).toBe("News from 2 tickets.");
  expect(newsText([news("1", "asks", "a"), news("2", "asks", "b"), news("3", "ready", "a"), news("4", "ready", "b")])).toBe("2 tickets are ready to check.");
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
