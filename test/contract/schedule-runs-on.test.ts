// Outside-in contract: a schedule's "Runs on" (teammate, provider, model, effort, account) over HTTP, and an old
// schedule file the new fields leave untouched. See contracts/api.md "Schedules" (Runs on) and contracts/data-files.md.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";

let d: Daemon;
const SLUG = "runson";
const base = `/api/profiles/${SLUG}/schedules`;

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home }) => {
      // Two Claude accounts, so "only B" is a real choice.
      writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({ accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "default", chrome: "default", home: "default", auto: true, out: {} }));
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Runson", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const dir = () => join(d.home, "profiles", SLUG, "schedules");
const input = (extra: Record<string, unknown>) => ({ name: "Daily", title: "Daily {date}", body: "Look.", cron: "0 9 * * *", enabled: false, ...extra });

test("an AI, model, effort and account round trip, and unset ones stay out of the file", async () => {
  const plain = await d.api("POST", base, input({ model: "sonnet" }));
  expect(plain.status).toBe(201);
  const file = JSON.parse(readFileSync(join(dir(), `${plain.data.id}.json`), "utf8"));
  for (const k of ["teammate", "provider", "effort", "account"]) expect(k in file).toBe(false);

  const b = await d.api("POST", base, input({ provider: "claude", model: "opus", effort: "high", account: "b" }));
  expect(b.status).toBe(201);
  expect(b.data).toMatchObject({ provider: "claude", model: "opus", effort: "high", account: "b" });
  const row = (await d.api("GET", base)).data.find((x: any) => x.id === b.data.id);
  expect(row).toMatchObject({ provider: "claude", effort: "high", account: "b" });

  // Back to either account: the field leaves the file again.
  const either = await d.api("PATCH", `${base}/${b.data.id}`, { account: null });
  expect(either.status).toBe(200);
  expect("account" in JSON.parse(readFileSync(join(dir(), `${b.data.id}.json`), "utf8"))).toBe(false);
  const hist = readFileSync(join(dir(), `${b.data.id}.history.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(hist.at(-1)).toMatchObject({ kind: "edited", action: "updated", fields: ["account"] });
});

test("refusals say what is wrong in plain words", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ teammate: "@ghost" }, "There is no teammate @ghost on this board. Pick one from the Team tab, or leave teammate empty to pick an AI."],
    [{ account: "z" }, 'There is no Claude account "z". Use default (A), b (B), or leave account empty for either account.'],
    [{ provider: "codex", account: "b" }, "An account can only be picked for Claude: leave account empty for Codex."],
  ];
  for (const [extra, error] of cases) {
    const r = await d.api("POST", base, input(extra));
    expect(r.status).toBe(400);
    expect(r.data.error).toBe(error);
  }
  const bad = await d.api("POST", base, input({ provider: "nope" }));
  expect(bad.status).toBe(400);
  expect(bad.data.error).toStartWith('"nope" is not an AI');
});

test("a teammate schedule nulls the AI fields but keeps its own account, shows the teammate's AI, follows a rename and says when it is gone", async () => {
  const p = (path: string) => `/api/profiles/${SLUG}${path}`;
  expect((await d.api("POST", p("/huddle-presets"), { name: "checker", prompt: "You check things.", scope: "board" })).status).toBe(201);
  const s = await d.api("POST", base, input({ teammate: "@checker", provider: "claude", account: "b", model: "opus" }));
  expect(s.status).toBe(201);
  expect(s.data).toMatchObject({ teammate: "checker", model: null });
  expect(s.data.provider ?? null).toBeNull();
  // The schedule's own account ("Only B") wins over the teammate's.
  expect(s.data.account).toBe("b");
  let row = (await d.api("GET", base)).data.find((x: any) => x.id === s.data.id);
  expect(row.teammateAi.provider).toBe("claude");
  expect(row.teammateGone).toBeUndefined();

  const renamed = await d.api("POST", p("/huddle-presets/checker/rename"), { name: "auditor" });
  expect(renamed.status).toBe(200);
  expect(renamed.data.schedules).toEqual([`${SLUG}:${s.data.id}`]);
  expect(JSON.parse(readFileSync(join(dir(), `${s.data.id}.json`), "utf8")).teammate).toBe("auditor");

  // Its schedule needs somebody else first; one removed by hand from the file leaves the schedule with nobody.
  const del = await d.api("DELETE", p("/huddle-presets/auditor?scope=board"));
  expect([del.status, del.data.missing]).toEqual([409, [`schedule:${SLUG}/${s.data.id}`]]);
  const presets = join(d.home, "profiles", SLUG, "huddle-presets.json");
  writeFileSync(presets, JSON.stringify(JSON.parse(readFileSync(presets, "utf8")).filter((x: any) => x.name !== "auditor")));
  row = (await d.api("GET", base)).data.find((x: any) => x.id === s.data.id);
  expect(row.teammateGone).toBe(true);
  const run = await d.api("POST", `${base}/${s.data.id}/run`, {});
  expect(run.status).toBe(200);
  expect(run.data.entry).toMatchObject({ kind: "error", message: "Didn't run: @auditor no longer exists" });
});

test("a schedule as a teammate pinned to B: Either account runs on B, Only A runs on A", async () => {
  const p = (path: string) => `/api/profiles/${SLUG}${path}`;
  const tm = await d.api("POST", p("/huddle-presets"), { name: "onlyb", prompt: "You check things.", provider: "claude", account: "b", scope: "board" });
  expect(tm.status).toBe(201);
  expect(tm.data.account).toBe("b");
  const either = await d.api("POST", base, input({ teammate: "@onlyb" }));
  expect(either.status).toBe(201);
  expect(either.data.account ?? null).toBeNull();
  const row = (await d.api("GET", base)).data.find((x: any) => x.id === either.data.id);
  expect(row.teammateAi).toMatchObject({ provider: "claude", account: "b" });
  const onlyA = await d.api("POST", base, input({ teammate: "@onlyb", account: "default" }));
  expect(onlyA.status).toBe(201);
  expect(onlyA.data.account).toBe("default");
  const pinOf = async (id: string) => {
    const run = await d.api("POST", `${base}/${id}/run`, {});
    expect(run.status).toBe(200);
    const t = await d.api("GET", p(`/tickets/${run.data.entry.ticketId}`));
    expect(t.status).toBe(200);
    return t.data.accountPin;
  };
  expect(await pinOf(either.data.id)).toBe("b");
  expect(await pinOf(onlyA.data.id)).toBe("default");
});

test("an old schedule file keeps its bytes (but the edit time) through an edit and gains no new keys", async () => {
  mkdirSync(dir(), { recursive: true });
  const old = {
    id: "oldsched1", name: "Old", title: "Old {date}", cron: "0 9 * * *", mode: "auto", body: "Hi.", enabled: false,
    skipIfRunning: true, tags: [], quiet: false, model: "sonnet", partOf: null, browsers: null,
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", lastFiredAt: null, lastError: null, nextRunAt: null,
  };
  const text = `${JSON.stringify(old, null, 2)}\n`;
  writeFileSync(join(dir(), "oldsched1.json"), text);
  const row = (await d.api("GET", base)).data.find((x: any) => x.id === "oldsched1");
  expect(row).toMatchObject({ id: "oldsched1", model: "sonnet" });
  // The schedules form sends every field, "claude" included, when nothing was picked.
  const r = await d.api("PATCH", `${base}/oldsched1`, { name: "Old", teammate: null, provider: "claude", model: "sonnet", effort: null, account: null });
  expect(r.status).toBe(200);
  // Every edit sets updatedAt, as before; everything else stays byte for byte.
  const after = JSON.parse(readFileSync(join(dir(), "oldsched1.json"), "utf8"));
  expect(after.updatedAt).not.toBe(old.updatedAt);
  expect(`${JSON.stringify({ ...after, updatedAt: old.updatedAt }, null, 2)}\n`).toBe(text);
});
