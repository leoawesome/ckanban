// Outside-in contract: several Claude accounts (`/api/claude-signin/accounts*`, contracts/api.md after "Claude's
// sign-in"). With one account nothing changes; once B is added and made active, a ticket run gets B's folder as
// CLAUDE_CONFIG_DIR while a ticket that needs Chrome stays on A (Chrome's account) and gets the run's environment as
// before. Changes are for the user only (the owner's phone stands in for the user, as in claude-signin.test.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { view } from "./runs";

let d: Daemon;
const SLUG = "accounts";

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_TICKET" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  expect((await d.api("POST", "/api/profiles", { name: "Accounts", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
const runOf = (id: string) => calls().filter((c) => !c.side && (c.env?.CKANBAN_TICKET ?? "").endsWith(`/${id}`)).at(-1);

async function runTicket(title: string, body = ""): Promise<any> {
  const r = await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body, mode: "auto", status: "ready" });
  expect(r.status).toBe(201);
  const id = r.data.id;
  await until(() => runOf(id), 30_000, `a run of ${title}`);
  return { id, call: runOf(id) };
}

test("one account: the list is A alone and runs get no folder of ours", async () => {
  const r = await d.api("GET", "/api/claude-signin/accounts");
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({ active: "default", chrome: "default", home: "default", auto: true });
  expect(r.data.accounts.map((a: any) => a.name)).toEqual(["A"]);
  const { id, call } = await runTicket("Fix a typo");
  expect(call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  const t = await view(d, SLUG, id);
  expect(t.claudeAccount ?? null).toBeNull();
});

test("adding and switching are for the user only", async () => {
  for (const sub of ["add", "active", "chrome", "remove"]) {
    const r = await d.api("POST", `/api/claude-signin/accounts/${sub}`, { id: "default" });
    expect(r.status).toBe(403);
  }
});

test("add B, make it active: plain runs use B's folder, Chrome runs stay on A", async () => {
  const add = await phone(d, "POST", "/api/claude-signin/accounts/add", {});
  expect(add.status).toBe(200);
  expect(add.data.added).toBe("b");
  const folder = join(d.home, "claude-accounts", "b");
  // History is shared with A's folder, nothing copied.
  expect(lstatSync(join(folder, "projects")).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(join(folder, ".claude.json"), "utf8")).hasCompletedOnboarding).toBe(true);

  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "zz" })).status).toBe(404);
  const use = await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "b" });
  expect(use.status).toBe(200);
  expect(use.data).toMatchObject({ active: "b", chrome: "default" });

  const plain = await runTicket("Refactor the parser");
  expect(plain.call.env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(plain.call.args).toContain("--no-chrome");
  await until(async () => (await view(d, SLUG, plain.id)).claudeAccount?.name === "B" || null);
  expect((await view(d, SLUG, plain.id)).claudeAccount).toEqual({ id: "b", name: "B", chrome: false });

  const chrome = await runTicket("X replies", "Use Chrome to post the replies.");
  expect(chrome.call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  await until(async () => (await view(d, SLUG, chrome.id)).claudeAccount?.name === "A" || null);
  expect((await view(d, SLUG, chrome.id)).claudeAccount).toEqual({ id: "default", name: "A", chrome: true });
});

test("remove B: off the list, A active again, its folder kept", async () => {
  expect((await phone(d, "POST", "/api/claude-signin/accounts/remove", { id: "default" })).status).toBe(400);
  const r = await phone(d, "POST", "/api/claude-signin/accounts/remove", { id: "b" });
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({ active: "default", chrome: "default", home: "default", auto: true });
  expect(r.data.accounts).toHaveLength(1);
  expect(existsSync(join(d.home, "claude-accounts", "b", "projects"))).toBe(true);
});
