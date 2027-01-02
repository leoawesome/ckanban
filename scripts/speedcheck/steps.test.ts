import { expect, test } from "bun:test";
import { Window, type HTMLElement } from "happy-dom";
import { PHONE, type Ctx } from "./steps";

const botId = "b".repeat(32);
const quick = PHONE.find(s => s.step.includes("quick chat"))!;
const finalReply = "Done with item 1249: the change is on line 12.";

async function openChat(title: string, reply: string, visible = true) {
  const { document } = new Window();
  document.body.innerHTML = `<button class="board-search-btn">Search</button>
    <div class="reply-text">${finalReply}</div>`;
  Object.defineProperty(document.querySelector(".board-search-btn")!, "offsetParent", { value: document.body });
  const evaluate = (expr: string) => Function("document", "return (" + expr + ")")(document);
  const page = {
    rect: evaluate,
    tap(button: HTMLElement) {
      if (button.textContent === "Search") {
        button.outerHTML = `<button class="board-search-done">Done</button><button class="board-search-done">All boards</button>`;
        return;
      }
      if (button.textContent === "All boards") {
        button.outerHTML = `<div class="cmdbar">
          <div role="option" id="cmd-a_chat-claude">Chat with Claude</div>
          <div role="option" id="cmd-a_chat-teammate_${botId}">Chat with Claude</div></div>`;
        return;
      }
      expect(button.id).toBe(`cmd-a_chat-teammate_${botId}`);
      document.body.innerHTML += `<div class="qc-phone"><span class="qc-title">${title}</span>
        <div class="reply-text"><p>${reply}</p></div></div>`;
      document.elementFromPoint = () => visible ? document.querySelector(".qc-phone p") : null;
    },
    waitFor: (expr: string) => evaluate(expr) ? 1 : null,
  };
  return quick.run({ page, slug: "big", api: async () => ({ teammates: [{ handle: "claude", botId }] }) } as unknown as Ctx);
}

test("phone opens the fixture teammate's long quick chat through search and All boards", async () => {
  expect(quick.limitMs).toBe(2500);
  expect((await openChat("Long quick chat", finalReply)).ms).toBeNumber();
});

test("another chat, an earlier reply or a covered reply cannot finish the timing", async () => {
  expect((await openChat("Other", finalReply)).ms).toBeNull();
  expect((await openChat("Long quick chat", "Done with item 1248")).ms).toBeNull();
  expect((await openChat("Long quick chat", finalReply, false)).ms).toBeNull();
});
