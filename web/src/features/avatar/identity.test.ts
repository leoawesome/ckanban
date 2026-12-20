import { expect, test } from "bun:test";
import { avatarFor, avatarKey, botName, defaultAvatar } from "./avatarLook";
import { deskWho } from "../ticket/deskView";
import { deskMate } from "../desk/desk";
import { faceMate } from "../quickchat/floatingAis";

const id = "12345678901234567890123456789012";
const look = {animal:"bear", tile:"mint"} as const;
const saved = { [id]: look, grok: {name:"Max", animal:"owl" as const} };
test("the permanent identity wins over a huddle handle or role", () => {
  const seat = {botId:id, handle:"grok", preset:"qa"};
  expect(avatarKey(seat)).toBe(id);
  expect(avatarFor(seat, saved)).toEqual(look);
  expect(defaultAvatar(seat)).toEqual(defaultAvatar(id));
});
test("changing software keeps one face", () => {
  expect(deskMate(id, {saved, ai:"grok"})).toEqual(deskMate(id, {saved, ai:"codex"}));
  expect(faceMate({id:"teammate:"+id, teammate:"max", name:"Max", kind:"grok"},saved).look).toEqual(look);
});
test("software has no nickname or desk", () => {
  expect(botName(saved,"grok")).toBe("Grok");
  expect(deskWho({status:"backlog"}, "grok")).toBe("");
});

test("only immutable original links inherit old tiles and no saved ID is overwritten", async () => {
  const { historicLook } = await import("./avatarLook");
  expect(historicLook({ botId:id, origin:"claude" }, {})).toEqual({animal:"fox", tile:"cream"});
  expect(historicLook({ botId:id, origin:"codex" }, {codex:{tile:"sand"}})).toEqual({animal:"owl", tile:"sand"});
  expect(historicLook({ botId:id, origin:null }, saved)).toBeNull();
  expect(historicLook({ botId:id, origin:"claude" }, saved)).toBeNull();
  expect(historicLook({ botId:id, origin:"claude" }, {[id]:{tile:"mint"}})).toBeNull();
});
