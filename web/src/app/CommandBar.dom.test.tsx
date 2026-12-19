import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CommandBar } = await import("./CommandBar");

test("incomplete searches keep partial answers and retry only failed sources", async () => {
  const original = globalThis.fetch;
  const requests: { source: string; query: string; reply: (data?: unknown) => void }[] = [];
  globalThis.fetch = ((url: string) => new Promise<Response>((resolve) => {
    const params = new URL(url, location.href).searchParams;
    requests.push({ source: params.get("scope") ?? "chat", query: params.get("q") ?? "",
      reply: data => resolve(data === undefined ? new Response("Unavailable", { status: 503 }) : Response.json(data)) });
  })) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
  const search = (value: string) => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const empty = { hits: [], total: 0, indexing: false };
  const done = [{ profile: "west", profileName: "West", title: "Quartz finished", id: "t_91", status: "done", body: "", summary: "" }];
  const retry = (source: string) => host.querySelector<HTMLButtonElement>(`button[aria-label*="${source}"]`)!;
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [],
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => requests.length === 1);
    requests[0].reply([]);
    search("Quartz");
    await wait(() => requests.length === 3);
    requests[2].reply(empty);
    requests[1].reply();
    await wait(() => host.textContent.includes("Nothing matches") || !!retry("Done"));
    expect(host.textContent).not.toContain("Nothing matches");
    expect(retry("Done").closest('[role="listbox"]')).toBeNull();
    retry("Done").click();
    await wait(() => requests.length === 4);
    expect(requests[3].source).toBe("done");
    expect(document.activeElement === host.querySelector("input")).toBe(true);
    expect(host.textContent).toContain("Searching");
    requests[3].reply(done);
    await wait(() => host.textContent.includes("Quartz finished"));
    search("Q");
    await wait(() => requests.length === 5);
    expect(requests[4].source).toBe("done");
    expect(host.textContent).not.toContain("Quartz finished");
    search("old");
    await wait(() => requests.length === 7);
    search("Quartz");
    await wait(() => requests.length === 9);
    expect(host.textContent).toContain("Quartz finished");
    requests[7].reply();
    requests[8].reply({ ...empty, total: 1, hits: [{ board: "west", ticketId: "t_2", title: "West chat", snippet: "Quartz", uuid: "a" }] });
    await wait(() => !!retry("Done") && host.textContent.includes("West chat"));
    expect(host.textContent).toContain("Quartz finished");
    search("absent");
    await wait(() => requests.length === 11);
    expect(host.textContent).not.toContain("West chat");
    requests[9].reply([]);
    requests[10].reply(empty);
    await wait(() => host.textContent.includes("Nothing matches"));
    requests[4].reply(done);
    requests[5].reply();
    requests[6].reply();
    search("Quartz");
    await wait(() => requests.length === 13);
    requests[11].reply(done);
    requests[12].reply();
    await wait(() => !!retry("chats"));
    expect(retry("Done")).toBeNull();
    expect(host.textContent).toContain("West chat");
    expect(host.textContent).toContain("Quartz finished");
    retry("chats").click();
    await wait(() => requests.length === 14);
    expect(requests[13].source).toBe("chat");
    requests[13].reply(empty);
    await wait(() => !host.textContent.includes("West chat"));
    expect(host.textContent).toContain("Quartz finished");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("all three failures have separate controls and retrying open tickets keeps the query", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (url: string) => {
    calls++;
    if (calls === 4 && url.includes("scope=open")) return Response.json([
      { profile: "west", profileName: "West", id: "t_2", title: "Jasper draft", status: "ready", body: "", summary: "" },
    ]);
    return new Response("Unavailable", { status: 503 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [],
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    for (let i = 0; i < 100 && !host.querySelector(".btn"); i++) await Bun.sleep(10);
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Jasper");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const retries = () => host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Retry"]');
    for (let i = 0; i < 100 && retries().length < 3; i++) await Bun.sleep(10);
    expect(retries().length).toBe(3);
    expect(host.textContent).not.toContain("Nothing matches");
    retries()[0].click();
    for (let i = 0; i < 100 && !host.textContent.includes("Jasper draft"); i++) await Bun.sleep(10);
    expect(host.textContent).toContain("Jasper draft");
    expect(input.value).toBe("Jasper");
    expect(retries().length).toBe(2);
    expect(calls).toBe(4);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
