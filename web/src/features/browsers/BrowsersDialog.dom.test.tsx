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
      expect(document.activeElement?.textContent).toBe("Signed in to");
    }
    await act(async () => reply(Response.json({ sites: [] })));
    expect(document.body.textContent).toContain("No sign-ins yet");
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
});
