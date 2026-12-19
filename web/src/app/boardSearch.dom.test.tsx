import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("../features/looks/builtin", () => ({ BOARD_LOOK: { id: "board" }, BUILTIN_LOOKS: [] }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("Done search keeps partial results and retries without reporting a false zero", async () => {
  const at = new Date().toISOString();
  const local = { id: "t_one", title: "Opal", status: "backlog", tags: ["gem"], createdAt: at, updatedAt: at, body: "" };
  const quartz = { ...local, id: "t_91", title: "Quartz finished", status: "done" };
  const page = (tickets: typeof local[]) => Response.json({ tickets, doneTotal: 150 });
  const requests: { url: URL; reply: (response: Response) => void }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map(slug => ({ slug, name: slug, path: "/" + slug })));
    if (url.searchParams.get("scope") === "search") return new Promise<Response>(reply => requests.push({ url, reply }));
    if (url.pathname.endsWith("/tickets")) return page([local]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
  const has = (s: string) => document.body.textContent!.includes(s);
  const retry = () => document.querySelector<HTMLButtonElement>('button[aria-label="Retry Done search"]');
  try {
    root.render(createElement(App));
    await wait(() => has("Opal"));
    const input = document.querySelector<HTMLInputElement>(".search input")!;
    const type = (value: string) => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("Quartz");
    await wait(() => requests.length === 1);
    requests[0].reply(new Response("", { status: 503 }));
    await Bun.sleep(30);
    expect(has("No matching tickets")).toBe(false);
    expect(has("0 of 1")).toBe(false);
    expect(has("Couldn’t search Done")).toBe(true);
    retry()!.click();
    await wait(() => requests.length === 2);
    expect(has("Searching Done")).toBe(true);
    expect(document.activeElement === input).toBe(true);
    requests[1].reply(page([quartz]));
    await wait(() => has("Quartz finished"));
    type("Missing");
    await wait(() => requests.length === 3);
    requests[2].reply(page([]));
    await wait(() => has("No matching tickets"));
    expect(has("0 of 2")).toBe(true);
    type("#gem");
    await wait(() => requests.length === 4);
    expect(requests[3].url.searchParams.get("tags")).toBe("gem");
    requests[3].reply(new Response("", { status: 503 }));
    await wait(() => !!retry());
    expect(has("Opal") && has("Quartz finished")).toBe(true);
    type("Opal #gem");
    await wait(() => requests.length === 5);
    expect(requests[4].url.searchParams.get("q")).toBe("opal");
    expect(requests[4].url.searchParams.get("tags")).toBe("gem");
    type("");
    await wait(() => !has("Searching Done"));
    requests[4].reply(new Response("", { status: 503 }));
    await Bun.sleep(30);
    expect(retry()).toBeNull();

    type("Quartz");
    await wait(() => requests.length === 6);
    location.hash = "#/west";
    window.dispatchEvent(new Event("hashchange"));
    await wait(() => requests.length === 7);
    expect(requests[6].url.pathname).toContain("/west/");
    requests[6].reply(page([]));
    await wait(() => has("No matching tickets"));
    requests[5].reply(page([quartz]));
    await Bun.sleep(30);
    expect(has("Quartz finished")).toBe(false);
    expect(has("No matching tickets")).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
