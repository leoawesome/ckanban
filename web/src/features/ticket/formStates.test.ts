import { expect, test } from "bun:test";
import { answersMessage, formStates, isAnswersMessage } from "./questionForms";

const q = [{ question: "Which size goes on the quotation?", options: [{ label: "4ft", recommended: true }, { label: "5ft" }] }];
const form = (uuid: string) => ({ uuid, role: "assistant" as const, kind: "text", questions: q });
const user = (text?: string) => ({ uuid: "u", role: "user" as const, kind: "text", ...(text === undefined ? {} : { text }) });
const answers = answersMessage(q, [{ picked: ["5ft"], otherOn: false, other: "" }]);

test("a typed chat message closes a form as replied, not answered", () => {
  expect([...formStates([form("f"), user("Why did you send 4 instead of 5?")])]).toEqual([[0, { state: "replied", by: 1 }]]);
  expect([...formStates([form("f"), user(answers)])]).toEqual([[0, { state: "answered", by: 1 }]]);
});

test("old chats still render: an entry without its words stays answered", () => {
  expect([...formStates([form("f"), user()])]).toEqual([[0, { state: "answered", by: 1 }]]);
});

test("a message on its way: typed text replies, the form's answers answer", () => {
  expect(formStates([form("f")], "typed").get(0)).toEqual({ state: "replied" });
  expect(formStates([form("f")], true).get(0)).toEqual({ state: "answered" });
  expect(isAnswersMessage(answers)).toBe(true);
  expect(isAnswersMessage("You can create quotation I believe")).toBe(false);
});

test("a form asked again after a typed reply is open", () => {
  const s = formStates([form("f1"), user("Why 4?"), form("f2")]);
  expect(s.get(0)).toEqual({ state: "replied", by: 1 });
  expect(s.get(2)).toEqual({ state: "open", key: "f2", from: { key: "f1", at: 0 } });
});

test("only the next form after a typed reply knows where the user's earlier picks are", () => {
  const from = (entries: Parameters<typeof formStates>[0], closed: string[] = []) => {
    const last = [...formStates(entries, false, new Set(closed))].at(-1)![1];
    return last.state === "open" ? last.from : "not open";
  };
  const why = user("Why 4?");
  // Two typed messages, and a board update that asks the new form once more.
  expect(from([form("f1"), why, why, form("f2")])).toEqual({ key: "f1", at: 0 });
  expect(from([form("f1"), why, form("f2"), form("f3")])).toEqual({ key: "f1", at: 0 });
  expect(formStates([form("f1"), why, form("f2"), form("f3")]).get(3)).toMatchObject({ key: "f2" });
  // A form asked again before the typed reply saved its picks under the first one's key.
  expect(from([form("f0"), form("f1"), why, form("f2")])).toEqual({ key: "f0", at: 1 });
  // Typed over twice: from the form right before.
  expect(from([form("f1"), why, form("f2"), why, form("f3")])).toEqual({ key: "f2", at: 2 });
  // Answered, skipped or taken back: the next one starts new.
  expect(from([form("f1"), user(answers), form("f2")])).toBeUndefined();
  expect(from([form("f1"), form("f2")], ["f1"])).toBeUndefined();
  expect(from([form("f1"), why, form("f2"), user(answers), form("f3")])).toBeUndefined();
  expect(from([form("f1"), why, form("f2"), form("f3")], ["f2"])).toBeUndefined();
});

// Bug t_20261215_xdgw: a note sent while Claude's run was still working (a "steer", written into the chat after the
// form) closed that run's form as "Replied in chat instead". Only a message typed after the run ends replies.
test("a message sent while the run still worked leaves its form open", () => {
  const steer = (text: string) => ({ ...user(text), uuid: "s", steer: true });
  expect(formStates([form("f"), steer("Don't forget the avatar we had, reuse it.")]).get(0)).toEqual({ state: "open", key: "f" });
  // The form's answers still answer it, also when they went in mid-run.
  expect(formStates([form("f"), steer(answers)]).get(0)).toEqual({ state: "answered", by: 1 });
  // A message typed after the run ended still replies instead of answering.
  expect(formStates([form("f"), steer("Reuse the avatar."), user("Why 4?")]).get(0)).toEqual({ state: "replied", by: 2 });
});

// Round 5 B: another ticket's message closed the user's open question. The server marks the ones that leave it open
// (keepsForm); one without the mark (an old chat, or its own main ticket's answer) closes it as before.
test("a message from another ticket leaves the form open when the server says so", () => {
  const peer = (keepsForm?: true) => ({ ...user("News."), uuid: "p", peer: { dir: "in", ticketId: "t_1", title: "Other" }, ...(keepsForm ? { keepsForm } : {}) });
  expect(formStates([form("f"), peer(true), peer(true)]).get(0)).toEqual({ state: "open", key: "f" });
  expect(formStates([form("f"), peer(true), user(answers)]).get(0)).toEqual({ state: "answered", by: 2 });
  expect(formStates([form("f"), peer(true), user("Take 4ft")]).get(0)).toEqual({ state: "replied", by: 2 });
  expect(formStates([form("f"), peer()]).get(0)).toEqual({ state: "replied", by: 1 });
});

// The message that left the form open started a run: words the user typed during it answer the older form.
test("words the user types while the ticket works on another's message close the form from before", () => {
  const passed = { ...user("Message from @pip on the Chat page: News."), uuid: "p", keepsForm: true };
  const steer = (text: string, more = {}) => ({ ...user(text), uuid: "s", steer: true, ...more });
  expect(formStates([form("f"), passed, steer("Take 4ft")]).get(0)).toEqual({ state: "replied", by: 2 });
  expect(formStates([form("f"), passed, steer("More.", { peer: { dir: "in", ticketId: "t_1" } })]).get(0)).toEqual({ state: "open", key: "f" });
  expect(formStates([form("f"), passed, steer("Message from @pip on the Chat page: More.", { keepsForm: true })]).get(0)).toEqual({ state: "open", key: "f" });
  // A form that run asked itself stays open.
  expect(formStates([form("f"), passed, form("g"), steer("Take 4ft")]).get(2)).toEqual({ state: "open", key: "f" });
});
