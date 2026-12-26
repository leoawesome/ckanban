import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

/** A working card's live line. */
function line(lastActivity: string) {
  const now = new Date().toISOString();
  const ticket = { id: "t_1", title: "Bags", status: "in_progress", createdAt: now, updatedAt: now, tags: [], needs: [], running: true, lastActivity, lastActivityAt: now } as unknown as Ticket;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Card ticket={ticket} column="in_progress" />));
  const got = host.querySelector(".activity-text")?.textContent;
  root.unmount();
  host.remove();
  return got;
}

test("a working card shows bold words without their stars, and leaves stars that mean something", () => {
  expect(line("Two jokes: **the baker** and **the egg**, both short")).toBe("Two jokes: the baker and the egg, both short");
  expect(line("**Reading** the price list")).toBe("Reading the price list");
  for (const same of ["Searching for **/*.ts in src/**", "Reading my_price_list.md", "Counting 2**3 and 4**5", "A cut **line", "Searching for src/**/*.tsx and web/**/*.css"]) expect(line(same)).toBe(same);
});
