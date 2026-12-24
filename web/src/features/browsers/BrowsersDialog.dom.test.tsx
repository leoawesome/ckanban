import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BrowsersDialog } = await import("./BrowsersDialog");

test("only a successful empty read says no sign-ins and each Retry reads the selected browser once", async () => {
  const browser = {
    name: "Sim", id: "sim", sharing: "single", default: true, state: "hidden", note: "", signIn: "Not checked",
    signedInByHand: [], holders: [], inUse: 0,
  };
  const state = { boardBrowsers: [browser], chrome: { installed: true }, browsers: [], boards: [], connected: [] };
  const reads: string[] = [];
  let reply!: (value: Response) => void;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/browsers")) return Response.json(state);
    reads.push(url);
    return new Promise<Response>(resolve => { reply = resolve; });
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(createElement(BrowsersDialog, { board: "qa", onClose() {} })));
    const path = "/api/board-browsers/sim/copied-logins";
    expect(reads).toEqual([path]);
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(document.body.textContent).not.toContain("No sign-ins yet");
      await act(async () => reply(Response.json({ error: "offline" }, { status: 503 })));
      expect(document.body.textContent).not.toContain("No sign-ins yet");
      const retry = document.querySelector<HTMLButtonElement>(".bw-pane [role=alert] button")!;
      expect(retry.textContent).toContain("Retry");
      retry.focus();
      await act(async () => retry.click());
      expect(reads).toEqual(Array(attempt + 1).fill(path));
      expect(document.body.textContent).toContain("Loading");
      expect(document.activeElement?.textContent).toBe("Sites");
    }
    await act(async () => reply(Response.json({ sites: [] })));
    expect(document.body.textContent).toContain("No sign-ins yet");
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
});

test("phone Back restores the browser button and list position on every visit", async () => {
  const boardBrowsers = Array.from({ length: 55 }, (_, i) => ({
    name: "Sim " + i, id: "b" + i, sharing: "single", default: !i, state: "hidden",
    note: "", signIn: "Not checked", signedInByHand: [], holders: [], inUse: 0,
  }));
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => Response.json(url.endsWith("/browsers")
    ? { boardBrowsers, chrome: { installed: true }, browsers: [], boards: [], connected: [] }
    : { sites: [] })) as unknown as typeof fetch;
  const width = window.innerWidth;
  window.happyDOM.setWindowSize({ width: 390, height: 844 });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const list = () => document.querySelector<HTMLElement>(".auto-list")!;
  try {
    await act(async () => root.render(createElement(BrowsersDialog, { onClose() {} })));
    for (const i of [45, 41]) {
      list().scrollTop = i * 50;
      const row = list().querySelectorAll("button")[i];
      row.focus();
      await act(async () => row.click());
      expect(list()).toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>(".auto-phone-bar button")!.click());
      expect(document.activeElement === list().querySelectorAll("button")[i]).toBe(true);
      expect(list().scrollTop).toBe(i * 50);
    }
  } finally {
    act(() => root.unmount());
    window.happyDOM.setWindowSize({ width });
    globalThis.fetch = original;
  }
});

test("on the phone the hint under Sign in to a site says that the window opens on the computer", async () => {
  const state = { boardBrowsers: [{ name: "Sim", id: "sim", sharing: "single", default: true, state: "hidden", note: "", signIn: "Not checked", signedInByHand: [], holders: [], inUse: 0 }],
    chrome: { installed: true }, browsers: [], boards: [], connected: [] };
  const original = globalThis.fetch, width = window.innerWidth;
  globalThis.fetch = (async (url: string) => Response.json(url.endsWith("/browsers") ? state : { sites: [] })) as unknown as typeof fetch;
  try {
    for (const [w, hint] of [[390, "Opens on your Mac. Tasks wait until you close the window."], [1280, "Tasks wait until you close the window."]] as const) {
      window.happyDOM.setWindowSize({ width: w, height: 844 });
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => root.render(createElement(BrowsersDialog, { board: "qa", onClose() {} })));
      if (w === 390) await act(async () => document.querySelector<HTMLButtonElement>(".auto-list button")!.click());
      expect(document.querySelector("[id$=signin-hint]")!.textContent).toBe(hint);
      expect(document.querySelector("[id$=look-hint]")!.textContent).toBe(hint.replace("Tasks wait until you close the window.", "Tasks keep working while it's open."));
      act(() => root.unmount());
    }
  } finally {
    window.happyDOM.setWindowSize({ width });
    globalThis.fetch = original;
  }
});
