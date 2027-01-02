import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://flowers.test/", width: 1280 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ShareMenu } = await import("./ShareMenu");

test.each(["price.md", "rose.png"])("away on a wide screen, %s starts with Download", (name) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    act(() => root.render(<ShareMenu slug="flowers" ticket={{ id: "rose", canCopyFile: true } as Ticket} name={name} variant="button" />));
    act(() => document.querySelector<HTMLButtonElement>(".share-btn")!.click());
    const menu = document.querySelector(".share-menu")!;
    expect(menu.firstElementChild?.textContent).toBe("Download");
    expect(menu.textContent).not.toMatch(/Copy file|Finder|Send as file/);
    expect(menu.textContent).toContain("Location on your Mac");
    expect(menu.querySelector(".share-path .sr-only")?.textContent).toBe(`File location on your Mac: ${name}`);
    expect(menu.querySelector(".share-path .cut-dir")).toBeNull();
    expect(menu.querySelector(".share-path .cut-file")?.textContent).toBe(name);
    expect(menu.textContent?.includes("Paste as text")).toBe(name.endsWith(".md"));
  } finally {
    act(() => root.unmount());
  }
});

test.each(["price.md", "mockups/cover-pink.html", "mockups/" + "rose-".repeat(20) + "final.html"])(
  "location keeps the file name and copies the full path for %s", async (name) => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const ticket = { id: "rose", outputDir: "/garden/flowers/outputs" } as Ticket;
    const path = `${ticket.outputDir}/${name}`;
    const start = path.lastIndexOf("/") + 1;
    try {
      act(() => root.render(<ShareMenu slug="flowers" ticket={ticket} name={name} variant="button" />));
      act(() => document.querySelector<HTMLButtonElement>(".share-btn")!.click());
      const row = document.querySelector(".share-path")!;
      const cut = row.querySelector(".cut-path");
      expect(cut?.getAttribute("title")).toBe(path);
      expect(cut?.getAttribute("aria-hidden")).toBe("true");
      expect(row.querySelector(".sr-only")?.textContent).toBe(`File location on your Mac: ${path}`);
      expect(cut!.querySelector(".cut-dir")?.textContent).toBe(path.slice(0, start));
      expect(cut!.querySelector(".cut-file")?.textContent).toBe(path.slice(start));
      if (name.endsWith("final.html")) {
        expect(cut!.querySelector(".cut-stem")?.textContent).toBe("rose-".repeat(20));
        expect(cut!.querySelector(".cut-tail")?.textContent).toBe("final.html");
      }
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data });
      cut!.querySelector(".cut-stem")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(data.getData("text/plain")).toBe(path);
      await act(async () => row.querySelector("button")!.click());
      expect(await navigator.clipboard.readText()).toBe(path);
    } finally {
      act(() => root.unmount());
    }
  },
);
