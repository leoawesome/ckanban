// Outside-in contract: the connect box (ask_connection in a ticket chat) and its answer route
// `POST .../connect-cards/:uuid` (contracts/api.md): user only, answered once, and the ticket goes on in a new run whose
// message says the service is connected or skipped.
//
// User-only routes refuse this test process on the local port, so the user's answers go through phone access (phone.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const SLUG = "conn";
const dir = mkdtempSync(join(tmpdir(), "ck-contract-connect-"));
const argsFile = join(dir, "claude-args.jsonl");

beforeAll(async () => {
  d = await startDaemon({
    env: {
      FAKE_ARGS_FILE: argsFile,
      // Every run of the fake Claude asks to connect Gmail with the connect box (tool use id tu_connect).
      FAKE_ASK_CONNECTION: JSON.stringify({ service: "claude.ai Gmail", reason: "to find the Acme invoice" }),
    },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  expect((await d.api("POST", "/api/profiles", { name: "Conn", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const askedRun = async (title: string) => {
  const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body: "check my email" })).data;
  const base = `/api/profiles/${SLUG}/tickets/${t.id}`;
  expect((await d.api("POST", `${base}/chat`, { text: "go" })).status).toBe(202);
  await until(async () => {
    const r = (await d.api("GET", base)).data;
    return r.runEndedAt && !r.running;
  }, 20_000, "the run that asks to connect");
  return base;
};

test("the connect box: Connected marks it answered and resumes the ticket in a new run", async () => {
  const base = await askedRun("Needs Gmail");
  const url = `${base}/connect-cards/tu_connect`;
  // User only.
  expect((await d.api("POST", url, { state: "connected" })).status).toBe(403);
  expect((await phone(d, "POST", url, { state: "connected" }, { "x-ckanban-run": `${SLUG}/x` })).status).toBe(403);
  // A bad answer; no box with that id.
  expect((await phone(d, "POST", url, { state: "maybe" })).status).toBe(400);
  expect((await phone(d, "POST", `${base}/connect-cards/tu_none`, { state: "connected" })).status).toBe(404);

  const runsBefore = readJsonl(argsFile).length;
  const r = await phone(d, "POST", url, { state: "connected" });
  expect(r.status).toBe(202);
  expect(r.data.connectCards.tu_connect).toMatchObject({ state: "connected", service: "claude.ai Gmail" });
  // Answered once.
  expect((await phone(d, "POST", url, { state: "skipped" })).status).toBe(409);
  const next = await until(() => readJsonl(argsFile).slice(runsBefore).find((a) => a.prompt?.includes("is connected")), 20_000, "the run after Connected");
  expect(next.prompt).toContain("Gmail is connected.");
  expect(next.prompt).not.toContain("claude.ai Gmail");
});

test("the connect box: Skip resumes the ticket saying the user skipped it", async () => {
  const base = await askedRun("Gmail, skipped");
  const runsBefore = readJsonl(argsFile).length;
  const r = await phone(d, "POST", `${base}/connect-cards/tu_connect`, { state: "skipped" });
  expect(r.status).toBe(202);
  expect(r.data.connectCards.tu_connect).toMatchObject({ state: "skipped" });
  const next = await until(() => readJsonl(argsFile).slice(runsBefore).find((a) => a.prompt?.includes("skipped connecting")), 20_000, "the run after Skip");
  expect(next.prompt).toContain("I skipped connecting Gmail. Carry on without it");
});
