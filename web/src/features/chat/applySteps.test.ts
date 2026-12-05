import { expect, test } from "bun:test";
import { applySteps, familyBack } from "./applySteps";

class Cancel extends Error {}
const isCancel = (e: unknown) => e instanceof Cancel;

test("Not now in the start box applies nothing and puts the family move back", async () => {
  const calls: string[] = [];
  const r = await applySteps({
    move: async () => calls.push("move"), moveBack: async () => calls.push("back"),
    update: async () => { calls.push("update"); throw new Cancel(); }, isCancel,
  });
  expect(r).toBe("cancelled");
  // The refused update changed nothing on the server; no second update without the start.
  expect(calls).toEqual(["move", "update", "back"]);
});

test("Apply without a family move: one update, applied", async () => {
  const calls: string[] = [];
  expect(await applySteps({ update: async () => calls.push("update"), isCancel })).toBe("applied");
  expect(calls).toEqual(["update"]);
});

test("a real error still reaches the caller", async () => {
  await expect(applySteps({ update: async () => { throw new Error("boom"); }, isCancel })).rejects.toThrow("boom");
});

test("any error after the family move puts it back, and undoes Start work's text write", async () => {
  const calls: string[] = [];
  await expect(applySteps({
    move: async () => calls.push("move"), moveBack: async () => calls.push("back"),
    write: async () => { calls.push("write"); return true; }, unwrite: async () => calls.push("unwrite"),
    update: async () => { calls.push("update"); throw new Error("couldn't close the huddle"); }, isCancel,
  })).rejects.toThrow("couldn't close the huddle");
  expect(calls).toEqual(["move", "write", "update", "unwrite", "back"]);
});

test("Not now after Start work's write: the write is undone; a write that wrote nothing isn't", async () => {
  const calls: string[] = [];
  expect(await applySteps({
    write: async () => { calls.push("write"); return false; }, unwrite: async () => calls.push("unwrite"),
    update: async () => { calls.push("update"); throw new Cancel(); }, isCancel,
  })).toBe("cancelled");
  expect(calls).toEqual(["write", "update"]);
});

test("the move goes back even when undoing the write fails", async () => {
  const calls: string[] = [];
  await expect(applySteps({
    move: async () => calls.push("move"), moveBack: async () => calls.push("back"),
    write: async () => true, unwrite: async () => { throw new Error("undo refused"); },
    update: async () => { throw new Cancel(); }, isCancel,
  })).rejects.toThrow("undo refused");
  expect(calls).toEqual(["move", "back"]);
});

test("Not now puts back the earlier family link, an old plan's parentId too", () => {
  expect(familyBack({ partOf: "t_a" })).toBe("t_a");
  expect(familyBack({ parentId: "t_plan" })).toBe("t_plan");
  expect(familyBack({})).toBeNull();
});
