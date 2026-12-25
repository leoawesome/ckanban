// The board restarting with Terminal open: the server says the shell exited, then the connection goes. xterm is a
// stand-in that keeps what is written and passes on what is typed; the socket is one the test opens and closes.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

let coarse = false;
window.matchMedia = ((q: string) => ({ get matches() { return coarse && q.includes("coarse"); }, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
let type = (_: string) => {};
const off = { dispose() {} };
mock.module("@xterm/xterm/css/xterm.css", () => ({}));
mock.module("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
mock.module("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80; rows = 24; options = {};
    loadAddon() {} open() {} attachCustomKeyEventHandler() {} reset() {} write() {} focus() {} dispose() {}
    onResize() { return off; }
    onData(cb: (data: string) => void) { type = cb; return off; }
  },
}));
class Socket {
  static OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  sent: { type: string }[] = [];
  onopen?: () => void; onclose?: () => void; onmessage?: (e: { data: string }) => void;
  constructor(readonly url: string) { Socket.all.push(this); }
  send(m: string) { this.sent.push(JSON.parse(m)); }
  close() { this.readyState = 3; }
  answers() { this.readyState = 1; this.onopen?.(); }
  exits() { this.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) }); }
  drops() { this.readyState = 3; this.onclose?.(); }
}
Object.assign(globalThis, { WebSocket: Socket });
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TerminalView } = await import("./TerminalView");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => { await act(async () => root?.unmount()); document.body.innerHTML = ""; Socket.all = []; });
async function open() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(TerminalView, { slug: "east", active: true, restartSignal: 0, command: null })));
  await act(async () => Socket.all[0].answers());
  return Socket.all[0];
}
const banner = () => document.querySelector(".terminal-banner")?.textContent;
/** The board restarts: it stops the shell, says so, and is gone. */
const restart = (s: Socket) => act(async () => { s.exits(); s.drops(); });

test("after a board restart Terminal says it is reconnecting and gets a new shell by itself", async () => {
  await restart(await open());
  expect(banner()).toBe("Disconnected from the shell. Reconnecting in 1s… Reconnect now");
  await act(() => Bun.sleep(1100));
  expect(Socket.all).toHaveLength(2);
  await act(async () => Socket.all[1].answers());
  expect(banner()).toBeUndefined();
  await act(async () => type("l"));
  expect(Socket.all[1].sent).toEqual([{ type: "input", data: "l" }] as never);
});

test("a key pressed while disconnected connects at once", async () => {
  await restart(await open());
  await act(async () => type("l"));
  expect(Socket.all).toHaveLength(2);
});

test("a shell that exits while the board runs stays as it was: no banner, any key restarts it", async () => {
  const s = await open();
  await act(async () => s.exits());
  expect(banner()).toBeUndefined();
  await act(async () => type("l"));
  expect(s.sent).toEqual([{ type: "restart" }]);
  expect(Socket.all).toHaveLength(1);
});

test("on a touch screen the banner has its own place between the terminal and the key row", async () => {
  coarse = true;
  try {
    await restart(await open());
    expect([...document.querySelector(".terminal-view.keys")!.children].map((e) => e.className)).toEqual(["terminal-host", "terminal-banner", "term-keys"]);
  } finally {
    coarse = false;
  }
});
