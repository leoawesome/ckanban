import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketMenu } = await import("./TicketMenu");
import type { Ticket } from "../../lib/api";

for (const branch of [null, "ck/another-name"]) {
  test(`Copy ticket ID directly from the menu (${branch ?? "no branch"})`, async () => {
    const id = branch ? "t_20261217_abcd" : "t_20261217_efgh";
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const noop = () => {};
    const write = navigator.clipboard.writeText;
    try {
      act(() => root.render(createElement(TicketMenu, {
        ticket: { id, branch, status: "backlog", runCount: 0, resumeCommand: "resume" } as Ticket,
        otherAi: "Codex", working: false, live: false, boardCap: null,
        onCap: async () => {}, onBranch: noop,
        onCheckPr: noop, onReportBug: noop, onDelete: noop,
      })));
      act(() => host.querySelector("button")!.click());
      const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const button = items[0]!;
      expect(button.textContent).toContain("Copy ticket ID");
      expect(document.body.textContent).not.toMatch(/Work details|Claude Code chat|Resume in|rough version|last run did/);
      if (branch) {
        expect(items[1]!.textContent).toContain("Copy branch");
        await act(async () => items[1]!.click());
        expect(await navigator.clipboard.readText()).toBe(branch);
      } else {
        expect(document.body.textContent).not.toContain("Copy branch");
      }
      navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
      await act(async () => button!.click());
      expect(button!.textContent).toContain("Copy failed");
      navigator.clipboard.writeText = write;
      await act(async () => button!.click());
      expect(await navigator.clipboard.readText()).toBe(id);
      expect(button!.textContent).toContain("Copied");
    } finally {
      navigator.clipboard.writeText = write;
      act(() => root.unmount());
      host.remove();
    }
  });
}
