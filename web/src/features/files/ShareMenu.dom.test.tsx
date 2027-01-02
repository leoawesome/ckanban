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
    expect(menu.querySelector("input")?.getAttribute("aria-label")).toBe("File location on your Mac");
    expect(menu.textContent?.includes("Paste as text")).toBe(name.endsWith(".md"));
  } finally {
    act(() => root.unmount());
  }
});
