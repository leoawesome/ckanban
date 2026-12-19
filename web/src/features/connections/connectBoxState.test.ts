import { expect, test } from "bun:test";
import type { McpServer } from "../../lib/api/types/connections";
import { connectBoxState, reasonSentence } from "./connectBoxState";

const srv = (name: string, over: Partial<McpServer> = {}): McpServer => ({
  name, target: "", transport: "http", scope: "user", status: "needs_auth", message: null, attention: false, login: null,
  boards: [], move: { can: false, why: null }, leftover: null, ...over,
});
const waiting = { state: "waiting" as const, url: null, error: null, startedAt: "", claudeAi: false, canPaste: false };

test("connectBoxState: answered, replaced and loading boxes", () => {
  const base = { servers: [srv("linear")], service: "linear", signing: false };
  expect(connectBoxState({ ...base, answered: { state: "connected" } })).toBe("connected");
  expect(connectBoxState({ ...base, answered: { state: "skipped" } })).toBe("skipped");
  // An answer wins over being replaced; an unanswered older box is closed.
  expect(connectBoxState({ ...base, answered: { state: "skipped" }, old: true })).toBe("skipped");
  expect(connectBoxState({ ...base, old: true })).toBe("old");
  expect(connectBoxState({ ...base, servers: null })).toBe("loading");
  expect(connectBoxState({ ...base, service: "gone" })).toBe("missing");
});

test("connectBoxState: asking, signing in, failed and connected", () => {
  const one = (s: McpServer, signing = false) => connectBoxState({ servers: [s], service: s.name, signing });
  expect(one(srv("linear"))).toBe("asking");
  expect(one(srv("claude.ai Gmail", { scope: "claude.ai", transport: null }))).toBe("external");
  expect(one(srv("claude.ai Slack", { scope: "claude.ai", status: "connected" }))).toBe("external");
  // This box's Connect, or a sign-in started elsewhere (Connections).
  expect(one(srv("linear"), true)).toBe("signing");
  expect(one(srv("linear", { login: waiting }))).toBe("signing");
  expect(one(srv("linear", { login: { ...waiting, state: "failed" } }))).toBe("failed");
  // Connected: ready (the box tells Claude by itself only after its own Connect).
  expect(one(srv("linear", { status: "connected" }), true)).toBe("ready");
  expect(one(srv("linear", { status: "connected" }))).toBe("ready");
  // No sign-in can fix a program on this Mac, or a tool waiting for an approval.
  expect(one(srv("files", { transport: "stdio", status: "failed" }))).toBe("cant");
  expect(one(srv("proj", { status: "pending" }))).toBe("cant");
});

test("Claude's reason reads as its own sentence", () => {
  expect(reasonSentence("to read the subject of the newest email in your inbox (read only)")).toBe("To read the subject of the newest email in your inbox (read only).");
  expect(reasonSentence("I need it to find the invoice.")).toBe("I need it to find the invoice.");
  expect(reasonSentence("  Can I read your mail?  ")).toBe("Can I read your mail?");
  expect(reasonSentence('It said "done."')).toBe('It said "done."');
  expect(reasonSentence("")).toBe("");
});
