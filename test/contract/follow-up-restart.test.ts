// Outside-in contract: a finished ticket that waits for the board's restart asks for nobody, and the check after a late
// restart starts in a fresh chat when the old one is large and cold (contracts/api.md "What a follow-up waits for").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Daemon } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";
import { writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, type Step, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "follow-restart";
const P = `/api/profiles/${SLUG}`;
const well: Step = { status: "done", text: "Built it.", summary: "Built it." };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-followrestart-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300" }, before: ({ home }) => writeRemoteJson(home, true) });
  expect((await d.api("POST", "/api/profiles", { name: "Follow restart", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

/** The transcript of a session, wherever the trial board's Claude saved it. */
const transcript = (session: string): string => {
  const dir = join(d.env.CLAUDE_CONFIG_DIR!, "projects");
  return join(dir, (readdirSync(dir, { recursive: true }) as string[]).find((f) => f.endsWith(`${session}.jsonl`))!);
};
/** The chat's last reply: this many tokens in it, this long ago. */
const lastReply = (session: string, tokens: number, hoursAgo: number) =>
  appendFileSync(transcript(session), JSON.stringify({
    type: "assistant", uuid: crypto.randomUUID(), sessionId: session, timestamp: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
    message: { id: `m-${tokens}`, model: "claude-opus-5-6", role: "assistant", content: [{ type: "text", text: "Waits for the restart." }], usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: tokens, cache_creation: { ephemeral_1h_input_tokens: tokens, ephemeral_5m_input_tokens: 0 } } },
  }) + "\n");

test("a finished ticket waits for the restart in quiet; its late check starts fresh, one of a short chat goes on in it", async () => {
  const made: Record<string, { id: string; session: string }> = {};
  for (const [name, tokens] of [["big", 300_000], ["small", 40_000]] as const) {
    const id = (await d.api("POST", `${P}/tickets`, { title: name, body: s.set(name, [well, well]) })).data.id;
    expect((await d.api("PATCH", `${P}/tickets/${id}`, { status: "ready" })).status).toBe(200);
    const t = await settled(d, SLUG, id, (x) => x.outcome === "done" && !x.runStartedAt);
    expect(t.attention.kind).toBe("review");
    expect((await d.api("POST", `${P}/tickets/${id}/follow-up`, { after: "8h", note: "Try the cart live", waitsFor: { restart: true } })).status).toBe(201);
    expect((await view(d, SLUG, id)).attention).toBeNull();
    lastReply(t.sessionId, tokens, 2);
    made[name] = { id, session: t.sessionId };
  }
  expect((await d.api("GET", "/api/inbox")).data).toEqual([]);
  d.kill();
  await d.exited();
  await d.respawn();
  for (const name of ["big", "small"]) {
    const { id, session } = made[name];
    const t = await settled(d, SLUG, id, (x) => s.runs(name).length === 2 && x.outcome === "done" && !x.runStartedAt);
    const prompt = s.runs(name)[1].prompt ?? "";
    expect(prompt).toContain("Try the cart live");
    expect(t.sessionId === session).toBe(name === "small");
    // Fresh: it gets the ticket and its last result with the check.
    expect(prompt.includes("# Last result")).toBe(name === "big");
    // The wait is over: its result shows again.
    expect(t.attention.kind).toBe("review");
  }
}, 90_000);
