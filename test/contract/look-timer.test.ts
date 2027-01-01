// Look around's timer with the Chat page on: every teammate's chat is on that page's board, and the timer must still run.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_CLAUDE, startDaemon, until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";

const claude = `#!/bin/sh
case " $* " in
  *" --help "*) echo "--tools --strict-mcp-config --disable-slash-commands --no-session-persistence --setting-sources --settings --effort ";;
  *" --disable-slash-commands "*) exec "${process.execPath}" -e '
    const input = JSON.parse(await Bun.stdin.text());
    const x = input.sources[0];
    console.log(JSON.stringify({result:JSON.stringify([{source:x.id,action:"Review change",reason:"New card"}]),total_cost_usd:0.25}));';;
  *) exec "${process.execPath}" "${FAKE_CLAUDE}" "$@";;
esac
`;

test("the timer looks around for a teammate whose chat is on the Chat page", async () => {
  const d = await startDaemon({
    stubs: { claude },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "150" },
    before: ({ home }) => {
      writeRemoteJson(home, true);
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "red" }));
    },
  });
  try {
    await d.api("POST", "/api/profiles", { name: "red", path: d.project });
    await d.api("POST", "/api/profiles/red/tickets", { title: "Bake the cake", status: "backlog" });
    const post = async (path: string, body = {}) => {
      const r = await phone(d, "POST", "/api/profiles/red/bot-homes" + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } };
    const { id } = await post("/create", { revision: (await post("")).revision, profile });
    await post("/" + id + "/message", { text: "Hello" });
    await until(async () => (await post("/" + id)).activity.cursor === 1);
    const path = "/" + id + "/routines";
    const { revision } = await post(path);
    await post(path, { action: "set", revision, job: "look", settings: { enabled: true, cadence: "2h" } });
    d.kill();
    await d.exited();
    const file = join(d.home, "bots-v1", "active", id, "routines.json");
    const state = await Bun.file(file).json();
    state.look.slot = "2020-03-01 03:00:00";
    writeFileSync(file, JSON.stringify(state));
    await d.respawn();
    const v = await until(async () => {
      const view = await post(path);
      return view.look.last && !view.look.running ? view : null;
    }, 10_000, "a look by the timer");
    expect(v.look.last.error, JSON.stringify(v.look)).toBeUndefined();
    expect(v.look.last.manual).toBe(false);
  } finally {
    await d.stop();
  }
}, 40_000);
