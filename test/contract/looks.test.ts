import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startDaemon } from "./daemon";
import { startMcp } from "./mcp";

test("retired Looks entry points leave existing files and tagged tickets intact", async () => {
  const id = "t_20261101_view";
  const files = {
    "looks/GUIDE.md": "Saved guide",
    "looks/sample/look.json": '{"kit":1}',
    "looks/sample/index.html": "<p>Saved page</p>",
    [`profiles/demo/tickets/${id}/ticket.md`]:
      `---\nid: ${id}\ntitle: Saved view\nstatus: backlog\ntags:\n  - look\ncreatedAt: "2026-11-01T08:00:00.000Z"\nupdatedAt: "2026-11-01T08:00:00.000Z"\n---\nLook folder: sample\n`,
  };
  const d = await startDaemon({
    before({ home, project }) {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(home, path)), { recursive: true });
        writeFileSync(join(home, path), content);
      }
      writeFileSync(join(home, "profiles/demo/profile.json"), JSON.stringify({ slug: "demo", name: "Demo", path: project }));
    },
  });
  try {
    expect((await d.api("GET", `/api/profiles/demo/tickets/${id}`)).status).toBe(200);
    expect((await d.api("GET", "/api/looks")).status).toBe(404);
    expect((await d.api("GET", "/api/looks/sample")).status).toBe(404);
    expect((await d.api("POST", "/api/looks", { id: "new", name: "New", kit: 1, html: "new" })).status).toBe(404);
    expect((await d.api("DELETE", "/api/looks/sample")).status).toBe(404);
    expect((await d.api("POST", "/api/looks/sample/restore", {})).status).toBe(404);
    const from = join(d.home, "looks/sample");
    for (const command of ["look", "looks"]) {
      const result = await d.cli([command, "install", from, "--id", "new"]);
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("look install");
    }
    const m = await startMcp(d);
    try {
      const answer = await m.call("install_look", { from, id: "new" });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("unknown tool");
    } finally {
      await m.close();
    }
    expect(readdirSync(join(d.home, "looks")).sort()).toEqual(["GUIDE.md", "sample"]);
    for (const [path, content] of Object.entries(files)) expect(readFileSync(join(d.home, path), "utf8")).toBe(content);
  } finally {
    await d.stop();
  }
}, 30_000);
