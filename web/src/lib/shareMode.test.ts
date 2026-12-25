import { expect, test } from "bun:test";
import { eventsPath, shareSid, sidOf, therePath, uploadPath } from "./shareMode";

test("only a share's own page path names a share", () => {
  expect(sidOf("/t/abcdefghi1")).toBe("abcdefghi1");
  expect(sidOf("/t/abcdefghi1/")).toBe("abcdefghi1");
  for (const p of ["/", "/t/", "/t/a/b", "/t/../api", "/t/a%2Fb", "/x/abcdefghi1", "/bakery/t_1"]) expect(sidOf(p)).toBeNull();
});

test("the board keeps its own addresses", () => {
  expect(shareSid()).toBeNull();
  expect([eventsPath(), therePath(), uploadPath()]).toEqual(["/api/events", "/api/restart", "/api/attachments"]);
});
