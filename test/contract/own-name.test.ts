// Outside-in contract: an AI reads teammates' names, never the 32-character id the board routes with. The run's first
// prompt, create_ticket's answer and the schedule tools' line, for the default teammate, a renamed and a deleted one.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { fixtureBot } from "./huddle-bots";
import { startMcp } from "./mcp";
import { running, Scripts, scriptDir, settled } from "./runs";

const p = "/api/profiles/red";
const ID = /[0-9a-f]{32}/;

test("a run, create_ticket and the schedule tools name teammates by handle", async () => {
  const scripts = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "own-name-"))));
  const d = await startDaemon({ env: { FAKE_SCRIPT_DIR: scripts.dir } });
  const post = async (path: string, body: object) => {
    const r = await d.api("POST", p + path, body);
    expect(r.status, r.text).toBeLessThan(300);
    return r.data;
  };
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "bot list");
    const path = join(d.project, "red");
    mkdirSync(path);
    await d.api("POST", "/api/profiles", { name: "red", path });
    const claude = (await post("/teammates/first", { ai: "claude", name: "claude" })).default;
    const writer = (await post("/teammates/create", { name: "writer", provider: "codex", scope: "global" })).teammate.name;
    expect([claude, writer].every((x) => ID.test(x))).toBe(true);

    /** The "# You are ..." line and the whole prompt of a new ticket's run. */
    const told = async (title: string) => {
      const t = await post("/tickets", { title, body: "Work.", mode: "auto" });
      expect(t.teammate).toBe(claude);
      await d.api("PATCH", `${p}/tickets/${t.id}`, { status: "ready" });
      await settled(d, "red", t.id, (x) => !!x.outcome);
      const system = readJsonl(d.env.FAKE_ARGS_FILE)
        .map((c) => c.args[c.args.indexOf("--append-system-prompt") + 1] as string)
        .filter((s) => s?.includes("this ticket is at your desk"))
        .at(-1)!;
      return { first: system.split("\n").find((l) => l.startsWith("# You are")), system };
    };
    const a = await told("First");
    expect(a.first).toBe("# You are @claude");
    expect(a.system).toContain("use these names (@claude), not the AI");
    expect(a.system).not.toContain(claude);

    const m = await startMcp(d, { cwd: path });
    try {
      // An ordinary ticket: the AI's own teammate adds nothing; somebody else is named.
      const top = (await m.call("create_ticket", { title: "Top", body: "x" })).text.match(/^Created main ticket (t_\w+) /)![1]!;
      const create = async (title: string, more = {}) => (await m.call("create_ticket", { title, body: "x", partOf: top, ...more })).text.replace(/t_\w+/g, "ID");
      expect(await create("One")).toBe("Created ID on board red in backlog (interview mode), part of ID: One");
      expect(await create("Two", { teammate: writer })).toBe("Created ID on board red in backlog (interview mode), part of ID (@writer, Codex): Two");
      // A task, made by its main ticket's run: its sentence already had the name.
      const gate = scripts.gate("main");
      const main = await post("/tickets", { title: "Main", body: scripts.set("main", [{ waitFile: gate.file }]), mode: "auto" });
      const inRun = await startMcp(d, { cwd: path, env: { CKANBAN_TICKET: `red/${main.id}` } });
      try {
        await d.api("PATCH", `${p}/tickets/${main.id}`, { status: "ready" });
        await running(d, "red", main.id);
        const task = await inRun.call("create_ticket", { title: "Task", body: "x", kind: "build", teammate: writer });
        expect(task.text).toMatch(/^Created tool ticket t_\w+ \(build\): Task\. Runs on @writer, /);
        expect(task.text).not.toMatch(ID);
      } finally {
        gate.release();
        await inRun.close();
      }

      const made = await m.call("create_schedule", { name: "Nightly", title: "N", body: "x", cron: "0 3 * * *", teammate: writer });
      const id = made.text.match(/Created schedule (\w+)/)![1];
      expect(made.text).not.toMatch(ID);
      expect((await m.call("list_schedules", {})).text).toEndWith("; runs as @writer on codex");
      const off = `${id}  [paused]  Nightly: Every day at 03:00 (0 3 * * *); runs as `;
      expect((await m.call("update_schedule", { id, enabled: false })).text).toBe(`Updated: ${off}@writer`);
      expect((await m.call("schedule_history", { id })).text).toStartWith(`${off}@writer on codex\n`);

      const revision = (await d.api("GET", p + "/teammates")).data.coreRevision;
      await post("/teammates/manage", { action: "rename", scope: "global", name: claude, newName: "fox", revision });
      expect((await told("Second")).first).toBe("# You are @fox");
      expect(await create("Three")).toBe("Created ID on board red in backlog (interview mode), part of ID (@fox): Three");

      // Deleted: plain words, never the id.
      fixtureBot(d, "writer", null);
      expect((await m.call("list_schedules", {})).text).toEndWith("; runs as a teammate (no longer exists: it doesn't run)");
      expect((await m.call("update_schedule", { id, name: "Nightly" })).text).not.toMatch(ID);
    } finally {
      await m.close();
    }
  } finally {
    await d.stop();
  }
}, 120_000);
