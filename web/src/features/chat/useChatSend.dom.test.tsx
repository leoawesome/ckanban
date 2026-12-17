// What Chat's Send tells the server (happy-dom): words the user typed may call a visitor by @, a tapped reply may not.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const sent: any[] = [];
globalThis.fetch = (async (_url: string, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response("{}", { headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useChatSend } = await import("./useChatSend");

test("each send identifies typed words and carries a distinct request ID", async () => {
  let chat!: ReturnType<typeof useChatSend>;
  const nothing = () => {};
  function Host() {
    chat = useChatSend({
      commands: null, draft: { typed: "ask @codex" }, images: { uploading: false, clearError: nothing } as any, onError: nothing, running: false, setDraft: nothing,
      setPending: nothing, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "t1" } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Host)));
  await act(async () => { await chat.send("ask @codex"); });
  await act(async () => { await chat.send("Ask @gemini", { draft: false }); });
  act(() => root.unmount());
  expect(sent).toMatchObject([{ text: "ask @codex" }, { text: "Ask @gemini", typed: false }]);
  expect(sent[0].typed).toBe(true);
  expect(sent.map(r => r.restartEligible)).toEqual([false, false]);
  expect(sent[0].requestId).toMatch(/^[a-f0-9-]{36}$/);
  expect(sent[1].requestId).not.toBe(sent[0].requestId);
});

test("programmatic chat calls default to no restart permission", async () => {
  const { api } = await import("../../lib/api");
  const start = sent.length;
  await api.chat("b", "t1", "Force restart");
  await api.newChat("b", "Force restart");
  await api.chatSend("b", "c1", "Force restart");
  expect(sent.slice(start).map(r => r.restartEligible)).toEqual([false, false, false]);
});
