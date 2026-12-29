import { expect, test } from "bun:test";
import { readFromHash } from "../features/helper/helperText";
import { chatHash, chatRoute } from "./hash";

test("an alert's tap opens a chat at a question, also once its message was marked read", () => {
  const tap = "#/~chat/moss?read=m1&asks=shop/t_1";
  const read = readFromHash(tap)!;
  expect(read).toEqual({ id: "m1", hash: "#/~chat/moss?asks=shop/t_1" });
  const place = { bot: "moss", ticket: null, asks: { board: "shop", id: "t_1" } };
  expect([chatRoute(tap), chatRoute(read.hash), chatRoute("#/~chat/moss?asks=shop%2Ft_1")]).toEqual([place, place, place]);
  // The question isn't part of the page's own address.
  expect(chatHash(place)).toBe("#/~chat/moss");
  expect(chatRoute("#/~chat/moss?asks=shop")).toEqual({ bot: "moss", ticket: null });
  expect(readFromHash("#/shop/t_1?read=m1")).toEqual({ id: "m1", hash: "#/shop/t_1" });
});
