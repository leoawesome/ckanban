import { expect, test } from "bun:test";
import { Window, type HTMLButtonElement } from "happy-dom";
import { PHONE, type Ctx } from "./steps";

const quick = PHONE.find(s => s.step.includes("quick chat"))!;
const finalReply = "Done with item 1249: the change is on line 12.";

async function openChat(title: string, reply: string, visible = true) {
  const { document } = new Window();
  document.body.innerHTML = `<nav class="phone-nav"><button>Board</button><button>Inbox</button><button>More</button></nav>
    <button class="ai-fab" data-ai="codex"></button><button class="ai-fab" data-ai="claude"></button>
    <div class="reply-text">${finalReply}</div>`;
  const evaluate = (expr: string) => Function("document", "return (" + expr + ")")(document);
  const page = {
    rect: evaluate,
    tap(button: HTMLButtonElement) {
      expect(button.dataset.ai).toBe("claude");
      document.body.innerHTML += `<div class="qc-phone"><span class="qc-title">${title}</span>
        <div class="reply-text"><p>${reply}</p></div></div>`;
      document.elementFromPoint = () => visible ? document.querySelector(".qc-phone p") : null;
    },
    waitFor: (expr: string) => evaluate(expr) ? 1 : null,
  };
  return quick.run({ page } as unknown as Ctx);
}

test("phone times the fixture teammate's long quick chat", async () => {
  expect(quick.limitMs).toBe(2500);
  expect((await openChat("Long quick chat", finalReply)).ms).toBeNumber();
});

test("another chat, an earlier reply or a covered reply cannot finish the timing", async () => {
  expect((await openChat("Other", finalReply)).ms).toBeNull();
  expect((await openChat("Long quick chat", "Done with item 1248")).ms).toBeNull();
  expect((await openChat("Long quick chat", finalReply, false)).ms).toBeNull();
});
