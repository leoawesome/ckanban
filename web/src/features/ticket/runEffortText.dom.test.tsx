import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useTicketSettings } = await import("./RunSettings");

globalThis.fetch = (async (url: string) => {
  if (url === "/api/claude/defaults") return Response.json({ model: "opus", effort: "xhigh" });
  if (url.endsWith("/teammates")) return Response.json({ teammates: [{ name: "claude", aiOf: "claude", runsOn: { ai: "claude", model: "opus", effort: null }, canWork: true }] });
  return Response.json({});
}) as unknown as typeof fetch;

test("with no effort set anywhere, the menu names Claude Code's own effort instead of 'default effort'", async () => {
  const profile = { slug: "plain", provider: "claude", model: "opus" } as Profile;
  const ticket = { id: "t", teammate: "claude", status: "planning", conversationProvider: "claude", updatedAt: "x" } as Ticket;
  let text = "";
  function Probe() { text = useTicketSettings(profile, ticket).effective.text; return null; }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(Probe)));
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  expect(text).toBe("Opus 5.5 · xhigh");
  act(() => root.unmount());
});
