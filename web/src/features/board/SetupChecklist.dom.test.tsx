import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The list listens for reconnects; no live updates here.
(globalThis as { EventSource?: unknown }).EventSource = class { close() {} addEventListener() {} };

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SetupChecklist } = await import("./SetupChecklist");

const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  globalThis.fetch = originalFetch;
});

/** The list as a page sees it, and what its steps open. `local`: the page is open on the board's own computer. */
async function show({ local = true, tailscale = null as string | null, address = null as string | null } = {}) {
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path.endsWith("/remote/cloudflare")) return Response.json({ lastVisit: address });
    return Response.json(path.endsWith("/remote") ? { local, lastVisit: tailscale } : { phoneReady: false });
  }) as typeof fetch;
  const opened: string[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(SetupChecklist, {
    slug: "bakery", teammate: true, ranTicket: true, onTeammate: () => {}, onNewTicket: () => {},
    onAlerts: () => opened.push("alerts"), onPhone: () => opened.push("phone access"),
  })));
  return opened;
}
const step = (label: string) => [...document.querySelectorAll("li")].find((li) => li.textContent!.startsWith(label))!;
const doAlerts = () => act(async () => step("Get alerts on your phone").querySelector("button")!.click());

test("opening the board on the phone comes before its alerts", async () => {
  await show();
  const labels = [...document.querySelectorAll(".setup-label")].map((l) => l.firstChild!.textContent);
  expect(labels.slice(-2)).toEqual(["Open the board on your phone", "Get alerts on your phone"]);
});

test("on the computer, the alerts step opens Phone access until a phone has visited", async () => {
  const opened = await show();
  await doAlerts();
  expect(opened).toEqual(["phone access"]);
});

for (const [name, facts] of [
  ["after a visit over Tailscale", { tailscale: "2026-12-25T06:00:00.000Z" }],
  ["after a visit at the web address", { address: "2026-12-25T06:00:00.000Z" }],
  ["on the phone itself", { local: false }],
] as const) {
  test(`the alerts step opens the alerts setting ${name}`, async () => {
    const opened = await show(facts);
    expect(step("Open the board on your phone").className).toBe("done");
    await doAlerts();
    expect(opened).toEqual(["alerts"]);
  });
}

test("a list hidden before stays hidden", async () => {
  localStorage.setItem("ckanban.setupHidden.bakery", "1");
  await show();
  expect(document.querySelector(".setup-card")).toBeNull();
});
