import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";

test("no software assignment or queued message with an absent or empty registry", async () => {
  const id = "t_20261217_lost";
  const p = "/api/profiles/red";
  const d = await startDaemon({ before({ home, project }) {
    const dir = join(home, "profiles/red");
    const at = new Date().toISOString();
    mkdirSync(join(dir, "tickets", id), { recursive: true });
    writeFileSync(join(dir, "profile.json"), JSON.stringify({ name: "Red", slug: "red", path: project, createdAt: at }));
    const meta = { id, title: "Lost", mode: "auto", status: "review", provider: "claude", createdAt: at, updatedAt: at, order: 1 };
    writeFileSync(join(dir, "tickets", id, "ticket.md"), `---\n${Bun.YAML.stringify(meta, null, 2)}\n---\nLost`);
  } });
  try {
    const store = join(d.home, "bots-v1");
    const published = existsSync(join(store, "active/index.json"));
    await until(() => existsSync(join(store, "active/index.json")), 30000, "registry");
    // Replay the atomic publication boundary without depending on request timing.
    renameSync(store, store + ".pending");
    const attempt = async () => {
      const ticket = await d.api("POST", p + "/tickets", { title: "Test", provider: "claude" });
      const schedule = await d.api("POST", p + "/schedules", { name: "Test", title: "Test", body: "Go", cron: "0 3 1 1 *" });
      const chat = await d.api("POST", p + "/tickets/" + id + "/chat", { text: "Do not queue" });
      const saved = await d.api("GET", p + "/tickets/" + id);
      expect(saved.status).toBe(200);
      return [ticket.status, schedule.status, chat.status, saved.data.queued ?? [], saved.data.runCount ?? 0];
    };
    const before = await attempt();
    renameSync(store + ".pending", store);
    // The upgrade made the AI's teammate, because this board has a ticket: without it, its list is empty.
    const index = join(store, "active/index.json");
    const saved = JSON.parse(readFileSync(index, "utf8"));
    expect(saved.bots.map((b: any) => b.origin)).toEqual(["claude"]);
    writeFileSync(index, JSON.stringify({ ...saved, bots: [], routing: {} }));
    const after = await attempt();
    const refused = [409, 409, 409, [], 0];
    expect({ published, before, after }).toEqual({ published: true, before: refused, after: refused });
  } finally {
    await d.stop();
  }
}, 60000);
