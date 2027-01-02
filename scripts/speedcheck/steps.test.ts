import { expect, test } from "bun:test";
import { Window, type HTMLElement } from "happy-dom";
import { DESKTOP, PHONE, type Ctx } from "./steps";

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

for (const [view, steps] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
  test(`${view} Activity times the slowest page, reaches the end and bounds mounted rows`, async () => {
    const step = steps.find(s => s.step.startsWith("Activity"))!;
    expect(step?.limitMs).toBe(1500);
    const { document } = new Window();
    document.body.innerHTML = '<button class="rail-activity">Activity</button><nav class="phone-nav"><button>Activity</button></nav><div class="card"></div>';
    const evaluate = (expr: string) => Function("document", "return (" + expr + ")")(document);
    let loads = 0, large = false;
    const open = () => {
      document.body.insertAdjacentHTML("beforeend", '<main class="activity"><div class="activity-scroll"><button class="activity-line"></button><button class="activity-more" data-before="a"></button></div></main>');
      const scroll = document.querySelector(".activity-scroll")!;
      Object.defineProperty(scroll, "scrollTop", { set() {
        const more = scroll.querySelector(".activity-more");
        if (!more) return;
        loads++;
        if (loads === 1) more.setAttribute("data-before", "b");
        else more.remove();
        if (large) scroll.insertAdjacentHTML("afterbegin", '<button class="activity-line"></button>'.repeat(400));
      } });
    };
    const page = {
      rect: evaluate, eval: (expr: string) => expr === "history.back()" ? document.querySelector(".activity")?.remove() : evaluate(expr), tap: open, click: open,
      waitFor: (expr: string) => evaluate(expr) ? loads === 1 ? 800 : 10 : null,
    };
    const ctx = { page, shot: async () => {} } as unknown as Ctx;
    expect((await step.run(ctx)).ms).toBe(800);
    expect(loads).toBe(2);
    document.querySelector(".activity")?.remove();
    large = true;
    await expect(step.run(ctx)).rejects.toThrow(/rows/);
  });
}
