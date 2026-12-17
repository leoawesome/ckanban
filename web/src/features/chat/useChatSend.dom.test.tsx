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

test("a tapped reply is sent as not typed; the message box's own words aren't marked", async () => {
  let chat!: ReturnType<typeof useChatSend>;
  const nothing = () => {};
  function Host() {
    chat = useChatSend({
      commands: null, draft: "ask @codex", images: { uploading: false, clearError: nothing } as any, onError: nothing, running: false, setDraft: nothing,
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
  expect(sent[0]).not.toHaveProperty("typed");
});
