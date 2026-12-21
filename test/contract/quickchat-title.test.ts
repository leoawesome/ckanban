import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { FAKE_CLAUDE, until } from "./daemon";
import { fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

test("a separate cheap title survives reload and searches, until the opener is discarded", async () => {
  const title = "Cultivar tomates en el balcón";
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", FAKE_ARGS_SIDE: "1", FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR",
    FAKE_SIDE_STDIN: "1", FAKE_SIDE_JSON: "1", FAKE_SIDE_TEXT: JSON.stringify({ title }) },
    before: ({ home }) => writeFileSync(home + "/claude-accounts.json", JSON.stringify({
      accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "b", chrome: "default",
    })),
  });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const base = "/api/profiles/ask/chats";
    const post = (path: string, body: object) => phone(d, "POST", base + path, body);
    const text = "¿Cómo plantar tomates?\n" + "a".repeat(5000) + "suffix311";
    const { id } = (await post("", { text })).data;
    const get = async (path: string) => (await d.api("GET", base + path)).data;
    const sides = () => readJsonl(d.env.FAKE_ARGS_FILE).filter(r => r.side && r.args.includes("--json-schema"));
    await until(async () => (await get("/" + id)).title === title, 20000, "automatic title");
    expect(sides()).toHaveLength(1);
    const [{ args, prompt, env }] = sides();
    expect(env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    expect(JSON.parse(prompt)).toEqual({ opening: text.slice(0, 2000) });
    await until(async () => !(await get("/" + id)).running, 20000, "first reply");
    d.kill();
    await d.exited();
    await d.respawn();
    expect(await get("/" + id)).toMatchObject({ title, firstMessage: text, renamed: false });
    for (const q of ["SUFFIX311", "cultivar"]) expect((await get("?q=" + q)).chats[0].id).toBe(id);
    await post("/" + id + "/messages", { text: "Gracias" });
    await until(async () => !(await get("/" + id)).running, 20000, "next reply");
    const { uuid } = (await get("/" + id + "/conversation")).entries[0];
    expect((await post("/" + id + "/rewind", { uuid })).status).toBe(200);
    expect((await get("?q=suffix311")).chats).toHaveLength(0);
    expect((await get("/" + id)).title).toBe("New chat");
    const codex = (await post("", { ai: "teammate:" + fixtureBot(d, "codex"), text: "Inspect the garden" })).data;
    const starts = () => readJsonl(d.env.FAKE_CODEX_LOG).filter(r => r.method === "thread/start");
    await until(() => starts().length >= 2, 20000, "Codex title");
    expect(starts().filter(r => r.params.model !== "gpt-6-luna")).toHaveLength(1);
    expect(starts().find(r => r.params.model === "gpt-6-luna")?.params).toMatchObject({ model: "gpt-6-luna", config: { model_reasoning_effort: "low" } });
    expect((await get("/" + codex.id)).title).toBe("Inspect the garden");
    expect(sides()).toHaveLength(1);
  } finally { await d.stop(); }
}, 60000);

test("a failed title is never retried even if the first reply fails", async () => {
  const d = await startDaemon({
    env: { FAKE_TRANSCRIPT: "1" },
    stubs: { claude: `#!/bin/sh
case " $* " in
  *" --json-schema "*) echo '{"titleAttempt":true}' >> "$FAKE_ARGS_FILE"; exit 1;;
  *" --input-format stream-json "*)
    if mkdir "$HOME/first-reply" 2>/dev/null; then export FAKE_MODE=fail; fi;;
esac
exec "${process.execPath}" "${FAKE_CLAUDE}" "$@"
` },
  });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const base = "/api/profiles/ask/chats";
    const text = "Inspect the garden";
    const { id } = (await phone(d, "POST", base, { text })).data;
    const idle = () => until(async () => {
      const c = (await d.api("GET", base + "/" + id)).data;
      return c.running ? null : c;
    }, 20000, "reply finished");
    const attempts = () => readJsonl(d.env.FAKE_ARGS_FILE).filter(r => r.titleAttempt);
    expect((await idle()).error).toBeTruthy();
    await until(() => attempts().length === 1, 10000, "title attempt despite failed reply");
    for (const message of ["Please try again", "Thanks"]) {
      await phone(d, "POST", base + "/" + id + "/messages", { text: message });
      expect(await idle()).toMatchObject({ title: text, titlePreview: true, error: null, started: true });
      await until(() => attempts().length > 0, 10000, "title attempt");
      expect(attempts()).toHaveLength(1);
    }
  } finally { await d.stop(); }
}, 60000);

for (const mode of ["fail", "slow"]) test(`fresh Codex never receives the ${mode} Claude opener`, async () => {
  const d = await startDaemon({ env: { FAKE_MODE: mode } });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const opener = "Only Claude sees cobalt-45192";
    const base = "/api/profiles/ask/chats";
    const { id } = (await phone(d, "POST", base, { text: opener })).data;
    const path = base + "/" + id;
    const chat = async () => (await d.api("GET", path)).data;
    if (mode === "slow") {
      await until(async () => readJsonl(d.env.FAKE_ARGS_FILE).some(r => r.args.includes("--input-format")), 10000, "Claude started");
      await phone(d, "POST", path + "/stop", {});
    }
    await until(async () => !(await chat()).running, 10000, "Claude finished");
    if (mode === "fail") expect((await chat()).error).toBeTruthy();
    expect((await phone(d, "PATCH", path, { ai: "teammate:" + fixtureBot(d, "codex") })).status).toBe(200);
    await phone(d, "POST", path + "/messages", { text: "Bake rye bread" });
    await until(async () => !(await chat()).running, 10000, "Codex finished");
    expect((await chat()).error).toBeFalsy();
    const saved = JSON.parse(readFileSync(d.home + "/profiles/ask/chats/" + id + ".json", "utf8"));
    if (saved.titleState === "naming") await until(() => readJsonl(d.env.FAKE_CODEX_LOG).filter(r => r.method === "turn/start").length > 1, 10000, "unexpected title request");
    const turns = readJsonl(d.env.FAKE_CODEX_LOG).filter(r => r.method === "turn/start");
    expect(JSON.stringify(turns)).toContain("Bake rye bread");
    expect(JSON.stringify(turns)).not.toContain(opener);
    expect(turns).toHaveLength(1);
    expect(saved.titleState).toBeFalsy();
  } finally { await d.stop(); }
}, 40000);

test("mask complete fields before clipping the title prompt", async () => {
  const secret = 'synthetic"key\\boundary-45192';
  const opening = "a".repeat(1985);
  const reply = "Work complete.".padEnd(785, "b");
  const d = await startDaemon({
    before({ home }) {
      writeFileSync(home + "/automation-passes.json", JSON.stringify({ version: 1,
        passes: [{ id: "k1", kind: "key", board: "ask", secret, status: "connected" }] }), { mode: 0o600 });
    },
    env: { FAKE_ARGS_SIDE: "1", FAKE_SIDE_STDIN: "1", FAKE_SIDE_JSON: "1",
      FAKE_EXTRA: reply.slice(14) + secret + "c".repeat(40) },
  });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    await phone(d, "POST", "/api/profiles/ask/chats", { text: opening + secret + "d".repeat(40) });
    const side = () => readJsonl(d.env.FAKE_ARGS_FILE).find(r => r.side && r.args.includes("--json-schema"));
    await until(side, 15000, "title prompt");
    expect(JSON.parse(side()!.prompt)).toEqual({ opening: opening + "***" + "d".repeat(12) });
  } finally { await d.stop(); }
}, 30000);

test("the opener names the chat and history while the first reply is still running", async () => {
  const title = "Mute alerts for three tasks";
  const d = await startDaemon({ env: { FAKE_MODE: "slow", FAKE_SIDE_JSON: "1", FAKE_SIDE_TEXT: JSON.stringify({ title }) } });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const base = "/api/profiles/ask/chats";
    const text = "Question. You know that I use this board to keep track of the quotation and status. How can I mute notifications for three tasks?";
    const { id } = (await phone(d, "POST", base, { text })).data;
    const chat = async () => (await d.api("GET", base + "/" + id)).data;
    await until(async () => (await chat()).title === title, 10000, "title before reply");
    expect(await chat()).toMatchObject({ running: true, firstMessage: text });
    expect((await d.api("GET", base + "?limit=1")).data.chats[0]).toMatchObject({ id, title });
    await phone(d, "POST", base + "/" + id + "/stop", {});
  } finally { await d.stop(); }
}, 30000);
