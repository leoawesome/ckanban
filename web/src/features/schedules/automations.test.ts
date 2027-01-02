import { expect, test } from "bun:test";
import type { Pass } from "./automationTypes";
import { addsPass, automationHash, automationInHash, boardCell, everyLabel, groupLastItems, loopStatus, loopSubtitle, resolveProposedPass, saveBlocker } from "./automations";

const pass = (p: Partial<Pass>): Pass => ({
  id: "p1", kind: "mcp", name: "linear", claudeName: null, url: null, envName: null, status: "connected", error: null, createdAt: "", usedBy: 0, ...p,
});

test("the Board column: ✓ for a linked pass, Connect for your own servers, a dash for claude.ai and project servers", () => {
  const server = (name: string, scope: any, transport: any = "http") => ({ name, scope, transport });
  expect(boardCell(server("linear", "user"), [pass({ claudeName: "linear" })])).toMatchObject({ kind: "ok" });
  expect(boardCell(server("linear", "user"), [])).toEqual({ kind: "connect", pass: null, how: "mcp" });
  expect(boardCell(server("cloudwatch", "local", "stdio"), [])).toEqual({ kind: "connect", pass: null, how: "local" });
  expect(boardCell(server("linear", "user"), [pass({ claudeName: "linear", status: "needs_reconnect" })])).toMatchObject({ kind: "connect", how: "mcp" });
  expect(boardCell(server("claude.ai Gmail", "claude.ai"), [])).toMatchObject({ kind: "none" });
  expect(boardCell(server("planted", "project", "stdio"), [])).toMatchObject({ kind: "none" });
  // No name matching: a pass named like a server isn't its board pass unless it was made from that row.
  expect(boardCell(server("linear", "user"), [pass({ name: "linear", claudeName: null })])).toMatchObject({ kind: "connect", pass: null });
});

test("a proposed connection is matched to a pass, or says what the card must still do", () => {
  const passes = [pass({ id: "a", claudeName: "linear" }), pass({ id: "b", kind: "key", name: "Jira", envName: "JIRA_KEY", status: "connected" })];
  expect(resolveProposedPass({ name: "Slack", from: "claude.ai Slack" }, passes)).toEqual({ pass: null, need: "external" });
  expect(resolveProposedPass({ name: "Linear", from: "linear" }, passes)).toMatchObject({ pass: { id: "a" }, need: null });
  expect(resolveProposedPass({ name: "Jira", envName: "JIRA_KEY" }, passes)).toMatchObject({ pass: { id: "b" }, need: null });
  expect(resolveProposedPass({ name: "Sentry", from: "sentry" }, passes)).toEqual({ pass: null, need: "connect" });
  expect(resolveProposedPass({ name: "Tracker", url: "https://mcp.tracker/mcp" }, passes)).toEqual({ pass: null, need: "connect" });
  expect(resolveProposedPass({ name: "Shop", envName: "SHOP_KEY" }, passes)).toEqual({ pass: null, need: "key" });
  expect(resolveProposedPass({ name: "Mystery" }, passes)).toEqual({ pass: null, need: "missing" });
});

test("list labels say whether it runs, and why not", () => {
  const base = { enabled: true, state: "ok" as const, lastError: null, lastCheckedAt: null, everyMinutes: 15, problems: [] };
  expect(loopStatus(base)).toEqual({ label: "On", tone: "ok" });
  expect(loopStatus({ ...base, enabled: false })).toEqual({ label: "Off", tone: "stopped" });
  expect(loopStatus({ ...base, state: "script_changed" })).toEqual({ label: "Review script", tone: "blocked" });
  expect(loopSubtitle({ ...base, enabled: false }, () => "x")).toBe("every 15 min");
  expect(loopSubtitle(base, () => "x")).toBe("every 15 min · not checked yet");
  expect(loopSubtitle({ ...base, state: "needs_connection", problems: ["Linear needs to be connected again (Connections)."] }, () => "x")).toBe("Linear needs to be connected again (Connections).");
  expect(loopStatus({ ...base, lastError: "exit 1" })).toEqual({ label: "Failing", tone: "err" });
  expect(loopStatus({ ...base, lastError: "exit 1", enabled: false }).label).toBe("Off");
  const once = { ...base, lastCheckedAt: "now", lastFailure: { at: "then", error: "exit 1" } };
  expect(loopSubtitle(once, (iso) => iso)).toBe("every 15 min · checked now · last failed then");
  expect(loopSubtitle({ ...once, lastError: "exit 1" }, (iso) => iso)).toBe("exit 1");
  expect(everyLabel(60)).toBe("hour");
  expect(everyLabel(120)).toBe("2 hours");
});

test("Save says why it is greyed out: a name, a script, and the start-by-itself box for Planning and Ready", () => {
  const ok = { name: "Linear", script: "echo", column: "backlog" as const, autoStart: false };
  expect(saveBlocker(ok)).toBeNull();
  expect(saveBlocker({ ...ok, name: "  " })).toContain("name");
  expect(saveBlocker({ ...ok, script: "" })).toContain("check script");
  expect(saveBlocker({ ...ok, column: "ready" })).toContain("Let the work start by itself");
  expect(saveBlocker({ ...ok, column: "planning", autoStart: true })).toBeNull();
});

test("the Last check tab lists new and skipped items and folds the ones that were already there", () => {
  const item = (id: string, state: "new" | "skipped" | "seen" | "first") => ({ id, title: id, state });
  const g = groupLastItems([item("a", "first"), item("b", "new"), item("c", "seen"), item("d", "skipped"), item("e", "first")]);
  expect(g.shown.map((i) => i.id)).toEqual(["b", "d"]);
  expect(g.first.map((i) => i.id)).toEqual(["a", "e"]);
  expect(g.seen.map((i) => i.id)).toEqual(["c"]);
});

test("an alert's address opens its automation on its board, and no other address does", () => {
  expect(automationInHash(automationHash("my shop", "ab12"))).toBe("ab12");
  for (const h of ["#/west", "#/west?browsers", "#/west/t_1?automation=x", "#/~messages/m_1?automation=x", "#/west?automation=", ""]) expect(automationInHash(h)).toBeNull();
});

test("adding a connection to a saved automation asks to read the script; a new one or taking one away doesn't", () => {
  expect(addsPass(["a"], ["a", "b"])).toBe(true);
  expect(addsPass(["a"], ["b"])).toBe(true);
  expect(addsPass(["a", "b"], ["b"])).toBe(false);
  expect(addsPass(undefined, ["a"])).toBe(false);
});

const comments = "  #!/bin/bash\r\n  \n\t# example\n";
const draft = { name: "Watch", script: comments, column: "backlog" as const, autoStart: false };
for (const openedScript of [undefined, "echo ok"]) test(`comments alone block a ${openedScript ? "changed" : "new"} script`, () => {
  expect(saveBlocker({ ...draft, openedScript })).toBe("Add a command under How it checks to save it. Lines starting with # don't run.");
});

test("an unchanged saved example and a command after comments can be saved", () => {
  expect(saveBlocker({ ...draft, openedScript: comments })).toBeNull();
  expect(saveBlocker({ ...draft, script: comments + "  echo '#'" })).toBeNull();
});

test("missing name and comments have one explanation", () => {
  expect(saveBlocker({ ...draft, name: " " })).toBe("Give it a name and add a command under How it checks to save it. Lines starting with # don't run.");
});

test("missing name and empty script have one explanation", () => {
  expect(saveBlocker({ ...draft, name: "", script: " " })).toBe("Give it a name and add a check script under How it checks to save it.");
});
