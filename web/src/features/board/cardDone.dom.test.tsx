import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");
const { fullTime } = await import("../../lib/time");

const days = (n: number) => new Date(Date.now() - n * 86_400_000 - 60_000).toISOString();
/** What the card's time says, its hover text and its machine date. */
function time(over: object) {
  const ticket = { id: "t_1", title: "Bags", status: "done", createdAt: days(40), updatedAt: days(1), tags: [], needs: [],
    session: { lastMessage: { role: "assistant", text: "Done.", at: days(13) }, updatedAt: days(13), openQuestions: 0 }, ...over } as unknown as Ticket;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Card ticket={ticket} column={ticket.status} />));
  const el = host.querySelector("time");
  const got = el && { text: el.textContent, title: el.title, at: el.dateTime };
  root.unmount();
  host.remove();
  return got;
}

test("a Done row shows when it was finished, also on hover", () => {
  const doneAt = days(3);
  expect(time({ doneAt })).toEqual({ text: "3d", title: fullTime(doneAt), at: doneAt });
  expect(time({ doneAt, session: null })).toEqual({ text: "3d", title: fullTime(doneAt), at: doneAt });
});

test("a Done row without a finish date keeps the last message, or the last change without a chat", () => {
  expect(time({})?.text).toBe("13d");
  expect(time({ doneAt: null })?.text).toBe("13d");
  expect(time({ session: null })?.text).toBe("1d");
});

test("other columns keep the last message, also with an old finish date", () => {
  expect(time({ status: "review", doneAt: days(3) })?.text).toBe("13d ago");
});
