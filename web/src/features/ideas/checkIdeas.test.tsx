import { expect, test, spyOn, afterEach, mock } from "bun:test";
import { api, type Ticket } from "../../lib/api";
import { checkIdeas } from "./checkIdeas";
import { checkMessage } from "./ideasText";

const ideas = ["Amber", "Black", "Cyan"].map((title, n) => ({ id: "i" + n, title, why: "reason", at: "now" }));
const run = () => checkIdeas("alpha", "D", ideas);
afterEach(() => mock.restore());
function setup(fail: Record<string, number>) {
  const mark = spyOn(api, "answerIdea").mockImplementation(async (_, __, id, state) => {
    const status = fail[id + state];
    if (status) throw Object.assign(new Error("refused"), { status });
    return {} as Ticket;
  });
  const chat = spyOn(api, "chat").mockResolvedValue({} as Ticket);
  return { mark, chat };
}

test("failed middle mark stays visible, retry only that idea", async () => {
  const fail = { i1doing: 503 };
  const { mark, chat } = setup(fail);
  const result = await run();
  expect(chat.mock.calls).toEqual([["alpha", "D", checkMessage([ideas[0], ideas[2]]), { typed: false }]]);
  expect(result.retry).toEqual([ideas[1]]);
  expect(result.message).toContain("Black");
  fail.i1doing = 0;
  await checkIdeas("alpha", "D", result.retry);
  expect(mark.mock.calls).toEqual(["i0","i1","i2","i1"].map(id => ["alpha","D",id,"doing"]));
  expect(chat.mock.calls[1]).toEqual(["alpha","D",checkMessage([ideas[1]]),{typed:false}]);
});

test("claimed and gone ideas are separate from retryable errors", async () => {
  const { chat } = setup({ i0doing: 409, i1doing: 404, i2doing: 400 });
  const result = await run();
  expect(chat).not.toHaveBeenCalled();
  expect(result.retry).toEqual([ideas[2]]);
  expect(result.message).toContain("Delivery unconfirmed");
  for (const i of ideas) expect(result.message).toContain(i.title);
});

test("refusal leaves competing and unowned marks alone and retains open failures", async () => {
  const { mark, chat } = setup({ i0doing: 409, i1doing: 400 });
  chat.mockRejectedValue(Object.assign(new Error("refused"), { status: 403 }));
  const result = await run();
  expect(mark).toHaveBeenCalledTimes(3);
  expect(result.retry).toEqual([ideas[1]]);
  expect(result.message).toContain("Chat refused the message for Cyan");
  expect(result.message).toContain("Black");
});

test("lost chat response never reopens or resends", async () => {
  const { mark, chat } = setup({});
  chat.mockRejectedValue(new Error("offline"));
  const result = await run();
  expect(mark).toHaveBeenCalledTimes(3);
  expect(result.retry).toEqual([]);
  expect(result.message).toContain("chat");
  expect(chat).toHaveBeenCalledTimes(1);
});

test("all marked sends once", async () => {
  const { chat } = setup({});
  expect((await run()).message).toBe("");
  expect(chat.mock.calls).toEqual([["alpha","D",checkMessage(ideas),{typed:false}]]);
});

test("all marks failed can retry without sending", async () => {
  const { chat } = setup({ i0doing: 503, i1doing: 503, i2doing: 503 });
  expect((await run()).retry).toEqual(ideas);
  expect(chat).not.toHaveBeenCalled();
});

test("a refused chat does not reopen marks without an ownership check", async () => {
  const { chat } = setup({});
  chat.mockRejectedValue(Object.assign(new Error("refused"), { status: 400 }));
  expect((await run()).retry).toEqual([]);
  expect(chat).toHaveBeenCalledTimes(1);
});

test("refusal cannot clear a replacement claim", async () => {
  const { mark, chat } = setup({});
  let owner = "ours";
  mark.mockImplementation(async (_, __, id, state) => {
    if (state === "open") owner = "none";
    return { ideaCards: { [id]: { state: "doing", at: owner } } } as Ticket;
  });
  chat.mockImplementation(async () => {
    owner = "another view";
    throw Object.assign(Error("refused"), { status: 403 });
  });
  await checkIdeas("alpha", "D", [ideas[1]]);
  expect(owner).toBe("another view");
});
