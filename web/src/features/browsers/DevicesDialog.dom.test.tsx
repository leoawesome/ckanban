import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
let refresh: () => void;
Object.assign(globalThis, { EventSource: class {
  onmessage?: (event: { data: string }) => void;
  constructor() { refresh = () => this.onmessage?.({ data: JSON.stringify({ type: "devices.updated" }) }); }
  close() {}
} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement, Fragment } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DevicesDialog } = await import("./DevicesDialog");

const { Toaster } = await import("../../components/toast");
const devices = ["sim0", "sim1"].map(name => ({ name, description: "Old", capacity: 1, using: [], waiting: [] }));
type Write = { body: unknown; finish: (result: Response) => void };
async function scenario(check: (requests: Write[]) => Promise<void>, reload?: () => Promise<Response>, initial: unknown = devices) {
  const requests: Write[] = [];
  let loaded = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url !== "/api/devices") {
      return new Promise<Response>(finish => requests.push({
        body: [init.method, url, init.body && JSON.parse(String(init.body))], finish,
      }));
    }
    expect(url).toBe("/api/devices");
    if (init.method === "GET") {
      if (loaded && reload) return reload();
      loaded = true;
      return Response.json(initial);
    }
    expect(init.method).toBe("POST");
    return new Promise<Response>(finish => requests.push({ body: JSON.parse(String(init.body)), finish }));
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(createElement(Fragment, null, createElement(DevicesDialog, { board: "qa", onClose() {} }), createElement(Toaster))));
    toggle();
    await check(requests);
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
}

const row = (i = 0) => document.querySelectorAll(".device")[i]!;
const toggle = (i = 0) => act(() => { row(i).querySelector<HTMLButtonElement>(".device-edit-btn")!.click(); });
const input = (field = 0, i = 0) => row(i).querySelectorAll("input")[field]!;
function type(value: string, field = 0, i = 0) {
  const el = input(field, i);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function submit(i = 0) {
  const form = row(i).querySelector("form")!;
  act(() => { for (let j = 0; j < 2; j++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
const saved = () => Response.json([{ ...devices[0], description: "Saved", capacity: 3 }, devices[1]]);

test("late device save leaves newer edits for a single deliberate second save", () => scenario(async requests => {
  type("Saved");
  type("3", 1);
  submit();
  type("Newer draft");
  type("4", 1);
  await act(async () => requests[0]!.finish(saved()));
  expect(input()?.value).toBe("Newer draft");
  expect(input(1).value).toBe("4");
  type("3", 1);
  submit();
  expect(requests.map(r => r.body)).toEqual([
    { name: "sim0", description: "Saved", capacity: 3 },
    { name: "sim0", description: "Newer draft" },
  ]);
  await act(async () => requests[1]!.finish(Response.json([{ ...devices[0], description: "Newer draft", capacity: 3 }, devices[1]])));
  expect(input()).toBeUndefined();
}));

test("identical retyping is a newer revision, unchanged second submit closes locally", () => scenario(async requests => {
  type("Saved");
  type("3", 1);
  submit();
  type("x");
  type("Saved");
  await act(async () => requests[0]!.finish(saved()));
  expect(input()?.value).toBe("Saved");
  submit();
  expect(requests).toHaveLength(1);
  expect(input()).toBeUndefined();
}));

const failure = () => Response.json({ error: "Save failed" }, { status: 400 });
for (const fail of [true, false]) {
  test(`Cancel and reopen isolates late ${fail ? "failure" : "success"}`, () => scenario(async requests => {
    type("Saved");
    type("3", 1);
    submit();
    toggle();
    toggle();
    type("4", 1);
    submit();
    await act(async () => requests[0]!.finish(fail ? failure() : saved()));
    expect(row().textContent).not.toContain("Save failed");
    expect(input().value).toBe(fail ? "Old" : "Saved");
    expect(input(1).value).toBe("4");
    submit();
    expect(requests.map(r => r.body)).toEqual([
      { name: "sim0", description: "Saved", capacity: 3 },
      { name: "sim0", capacity: 4 },
    ]);
  }));
}

test("failed save keeps both changes for retry", () => scenario(async requests => {
  type("Saved");
  submit();
  type("Newer draft");
  type("50", 1);
  await act(async () => requests[0]!.finish(failure()));
  expect(row().textContent).toContain("Save failed");
  submit();
  expect(requests.map(r => r.body)).toEqual([
    { name: "sim0", description: "Saved" },
    { name: "sim0", description: "Newer draft", capacity: 50 },
  ]);
}));

test("reversed device replies do not replace a sibling's saved baseline", () => scenario(async requests => {
  type("Saved");
  type("3", 1);
  submit();
  toggle(1);
  type("Second", 0, 1);
  submit(1);
  await act(async () => requests[1]!.finish(Response.json([devices[0], { ...devices[1], description: "Second" }])));
  await act(async () => requests[0]!.finish(saved()));
  expect(row(1).textContent).toContain("Second");
  expect(requests[1]!.body).toEqual({ name: "sim1", description: "Second" });
}, async () => Response.json([{ ...devices[0], description: "Saved", capacity: 3 }, { ...devices[1], description: "Second" }])));

test("an older refresh cannot undo the acknowledged baseline", async () => {
  let finishRead: ((value: Response) => void) | undefined;
  await scenario(async requests => {
    type("Saved");
    type("3", 1);
    submit();
    type("1", 1);
    act(() => refresh());
    await act(async () => requests[0]!.finish(saved()));
    await act(async () => finishRead!(Response.json(devices)));
    submit();
    expect(requests[1]?.body).toEqual({ name: "sim0", capacity: 1 });
  }, async () => finishRead ? saved() : new Promise<Response>(resolve => { finishRead = resolve; }));
});

for (const removed of [true, false]) {
  test(`event during save keeps a sibling's ${removed ? "removal" : "new capacity"} and draft`, async () => {
    let finishEvent!: (value: Response) => void;
    const latest = [{ ...devices[0], capacity: 3 }, ...removed ? [] : [{ ...devices[1], capacity: 5 }]];
    let reads = 0;
    await scenario(async requests => {
      toggle(1);
      type("Updated", 0, 1);
      type("3", 1);
      submit();
      act(() => refresh());
      await act(async () => requests[0]!.finish(Response.json(latest)));
      await act(async () => finishEvent(Response.json(latest)));
      expect(input(0, 1).value).toBe("Updated");
      if (removed) {
        submit(1);
        expect(requests).toHaveLength(1);
        expect(row(1).textContent).toContain("removed");
        toggle(1);
        expect(row(1)).toBeUndefined();
      } else {
        expect(input(1, 1).value).toBe("5");
        submit(1);
        expect(requests[1]?.body).toEqual({ name: "sim1", description: "Updated" });
      }
    }, () => ++reads === 1 ? new Promise(resolve => { finishEvent = resolve; }) : Promise.resolve(Response.json(latest)));
  });
}

test("a late Add cannot swallow a deliberate return to capacity 1", async () => {
  const extra = { ...devices[0], name: "sim2", description: "" };
  const latest = [{ ...devices[0], capacity: 3 }, devices[1], extra];
  await scenario(async requests => {
    act(() => { document.querySelector<HTMLButtonElement>(".device-new-btn")!.click(); });
    type("sim2");
    act(() => { row().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    type("3", 1, 1);
    submit(1);
    type("1", 1, 1);
    await act(async () => requests[1]!.finish(Response.json(latest)));
    await act(async () => requests[0]!.finish(Response.json([...devices, extra])));
    submit();
    expect(requests.map(r => r.body)).toEqual([
      { name: "sim2", description: "", capacity: 1 },
      { name: "sim0", capacity: 3 },
      { name: "sim0", capacity: 1 },
    ]);
  }, async () => Response.json(latest));
});

test("failed reconciliation blocks stale submits until Retry reads a current list", async () => {
  let reads = 0;
  await scenario(async requests => {
    type("3", 1);
    submit();
    type("1", 1);
    act(() => refresh());
    await act(async () => requests[0]!.finish(saved()));
    submit();
    expect(requests).toHaveLength(1);
    expect(input(1).value).toBe("1");
    await act(async () => { document.querySelector<HTMLButtonElement>(".load-banner button")!.click(); });
    submit();
    expect(reads).toBe(3);
    expect(requests.map(r => r.body)).toEqual([{ name: "sim0", capacity: 3 }, { name: "sim0", capacity: 1 }]);
  }, async () => ++reads === 3 ? saved() : failure());
});

test("a device added back with the same name cannot receive the removed draft", async () => {
  let reads = 0;
  await scenario(async requests => {
    toggle(1);
    type("Copy this", 0, 1);
    await act(async () => refresh());
    await act(async () => refresh());
    submit(1);
    expect(input(0, 1).value).toBe("Copy this");
    expect(input(0, 1).readOnly).toBe(true);
    expect(requests).toHaveLength(0);
    toggle(1);
    toggle(1);
    expect(input(0, 1).value).toBe("Old");
  }, async () => Response.json(++reads === 1 ? [devices[0]] : devices));
});

for (const action of ["Remove", "Undo", "Free"]) {
  test(`late ${action} cannot roll back the capacity baseline`, async () => {
    const held = { ...devices[1], using: [{ slug: "qa", id: "job", since: new Date().toISOString() }] };
    const initial = action === "Free" ? [devices[0], held] : devices;
    let reads = 0;
    await scenario(async requests => {
      if (action !== "Free") toggle(1);
      act(() => { row(1).querySelector<HTMLButtonElement>(action === "Free" ? ".device-free" : ".device-danger button")!.click(); });
      if (action === "Undo") {
        await act(async () => requests[0]!.finish(Response.json([devices[0]])));
        act(() => { document.querySelector<HTMLButtonElement>(".toast-action")!.click(); });
      }
      const delayed = requests.at(-1)!;
      type("3", 1);
      submit();
      type("1", 1);
      await act(async () => requests.at(-1)!.finish(saved()));
      await act(async () => delayed.finish(Response.json(action === "Remove" ? [devices[0]] : devices)));
      submit();
      expect(reads).toBe(2);
      expect(requests.map(r => r.body)).toEqual([
        action === "Free" ? ["POST", "/api/devices/sim1/free", { profile: "qa", id: "job" }] : ["DELETE", "/api/devices/sim1", undefined],
        ...action === "Undo" ? [{ name: "sim1", description: "Old", capacity: 1 }] : [],
        { name: "sim0", capacity: 3 }, { name: "sim0", capacity: 1 },
      ]);
    }, async () => {
      reads++;
      return action === "Remove" ? Response.json([{ ...devices[0], capacity: 3 }]) : saved();
    }, initial);
  });
}
