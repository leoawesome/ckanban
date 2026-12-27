// A migrated, disposable board and the fixture CLI only.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { startDaemon, until } from "./daemon";
import { readJsonl } from "./files";

test("one bot, four jobs and no lasting instructions", async () => {
  const roles = ["editor", "numbers", "syntax", "layout"];
  const marker = (role: string) => "PRIVATE_JOB_" + role;
  const heard = join(tmpdir(), crypto.randomUUID());
  const d = await startDaemon({
    env: { FAKE_TRANSCRIPT: "1", FAKE_HEARD_FILE: heard },
    before({ home }) {
      writeFileSync(
        join(home, "huddle-presets.json"),
        JSON.stringify([
          { name: "pip", aiOf: "claude", provider: "claude", prompt: "PIP_SOUL" },
          ...roles.map((name) => ({ name, prompt: marker(name), provider: "codex", canEdit: true, lead: true, workspace: "own" })),
        ]),
      );
    },
  });
  try {
    const base = "/api/profiles/roles";
    expect((await d.api("POST", "/api/profiles", { name: "Roles", path: d.project })).status).toBe(201);
    const api = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
      d.api(method, base + path, body, headers);
    const catalog = await until(
      async () => (await api("GET", "/huddle-roles")).data?.bots?.find((b: any) => b.name === "pip"),
      15000,
      "upgraded Pip",
    );
    const { botId } = catalog;
    const cli = await d.cli(["huddle", "roles", "roles"]);
    expect(cli.code).toBe(0);
    expect(JSON.parse(cli.stdout).roles.map((r: any) => r.roleId)).toContain("editor");
    const roster = roles.map((roleId) => ({ botId, roleId }));
    const ticket = async () => (await api("POST", "/tickets", { title: "Role check", body: "TICKET_BODY" })).data.id;
    const ticketId = await ticket();
    const start = (body: object) => api("POST", "/huddles", { ticketId, ...body });
    const root = join(d.home, "bots-v1", "active");
    const index = () => readFileSync(join(root, "index.json"), "utf8");
    const before = index();
    const privatePages = () =>
      ["soul.json", "memory.json", "boards/roles/soul.json", "boards/roles/memory.json"].map((file) => {
        const path = join(root, botId, file);
        return existsSync(path) ? readFileSync(path, "utf8") : null;
      });
    const originalPages = privatePages();
    expect((await start({ roster: [{ botId: "0".repeat(32), roleId: "editor" }] })).status).toBe(409);
    expect((await start({ roster: [{ botId, roleId: "editor", prompt: "second" }] })).status).toBe(400);
    const runs = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((r: any) => !r.side);
    for (let round = 0; round < 2; round++) {
      const started = await start(round ? { squad: "again" } : { roster, topic: "TICKET_TOPIC" });
      expect(started.status).toBe(201);
      const id = started.data.id;
      const path = "/huddles/" + id;
      const room = (action: string, body: object = {}, headers?: Record<string, string>) => api("POST", path + action, body, headers);
      const disk = () =>
        JSON.parse(readFileSync(join(d.home, "profiles", "roles", "huddles", id + ".json"), "utf8")).participants.filter(
          (p: any) => p.kind === "agent",
        );
      const seats = await until(
        async () => {
          const ps = disk();
          return ps.length === 4 && ps.every((p: any) => p.sessionId && p.status === "idle" && p.costUsd > 0) ? ps : null;
        },
        30000,
        "four separate replies",
      );
      expect(new Set(seats.map((p: any) => p.sessionId)).size).toBe(4);
      expect(new Set(seats.map((p: any) => p.token)).size).toBe(4);
      expect(seats.map((p: any) => p.handle)).toEqual(["pip", "pip-1", "pip-2", "pip-3"]);
      for (const p of seats) {
        expect(p).toMatchObject({ botId, lead: false, workspace: "shared", canEdit: false, savedAi: { provider: "claude" } });
        const launch = JSON.stringify(runs().find((r: any) => r.args.includes(p.sessionId)));
        expect(launch).toContain("PIP_SOUL");
        for (const r of roles) expect(launch.split(marker(r)).length).toBe(r === p.roleId ? 2 : 1);
        const transcript = await until(
          async () => {
            const r = await api("GET", path + "/participants/" + p.handle + "/session");
            return r.status === 200 && r.data.steps.some((step: any) => step.kind === "post") ? r.data : null;
          },
          30000,
          "transcript post for " + p.handle,
        );
        expect(transcript.sessionId).toBe(p.sessionId);
        expect(transcript.steps.some((s: any) => s.kind === "post")).toBe(true);
      }
      expect((await api("GET", path)).text).not.toContain("PRIVATE_JOB_");
      for (const p of seats) {
        expect(
          (
            await room(
              "/messages",
              { text: "Report from " + p.handle },
              { "x-ckanban-huddle-agent": id + "/" + p.handle + "/" + p.token },
            )
          ).data.from,
        ).toBe(p.handle);
      }
      const auth = (p: any) => ({ "x-ckanban-huddle-agent": id + "/" + p.handle + "/" + p.token });
      if (!round) {
        const echo = await room("/messages", { text: "@main " + marker("editor") }, auth(seats[0]));
        expect(echo.status).toBe(400);
        expect((await api("GET", path)).text).not.toContain(marker("editor"));
        const draft = (await room("/generic-squad")).data.setup;
        expect(JSON.stringify(draft)).not.toMatch(/TICKET_|PIP_SOUL|PRIVATE_JOB_/);
        draft.name = "again";
        const save = await api("POST", "/squads", { squad: draft });
        expect(save.status).toBe(201);
        expect(save.data.teammates.created).toEqual([]);
        const rows = (await api("GET", "/huddle-templates")).data.find((t: any) => t.name === "again").roster;
        expect(rows.map(({ botId, roleId }: any) => ({ botId, roleId }))).toEqual(roster);
        const msg = await room("/messages", { text: "@pip-2 check only this" });
        expect(msg.data.mentions).toEqual(["pip-2"]);
        const targeted = () =>
          readJsonl(heard)
            .filter((r: any) => r.text.includes("check only this"))
            .map((r: any) => r.session);
        await until(async () => targeted().length, 20000, "targeted reply");
        expect(targeted()).toEqual([seats[2].sessionId]);
        const part = "/participants/pip-2/";
        expect((await room(part + "stop")).status).toBe(200);
        expect((await room(part + "restart")).status).toBe(200);
        await until(
          async () => readJsonl(heard).some((r: any) => r.session === seats[2].sessionId && r.text.includes("was restarted")),
          // The stopped program ends and a new one starts, which can take over 10 s on a busy Mac.
          30000,
          "retry delivered to the same session",
        );
        expect((await room("/participants", { botId, roleId: "editor" })).data.added[0].handle).toBe("pip-4");
      }
      const done = await room(
        "/status",
        { status: "done", lessons: [{ text: marker("editor"), evidence: "observed" }] },
        auth(seats[0]),
      );
      expect(done.status).toBe(200);
      if (!round) {
        d.kill();
        await d.exited();
        await d.respawn();
        expect(
          disk()
            .slice(0, 4)
            .map((p: any) => [p.handle, p.botId, p.roleId, p.sessionId]),
        ).toEqual(seats.map((p: any) => [p.handle, p.botId, p.roleId, p.sessionId]));
      }
      expect((await room("/close")).status).toBe(200);
      expect(index()).toBe(before);
      expect(privatePages()).toEqual(originalPages);
    }
    const subset = await start({ roster: [{ ...roster[0], count: 4 }], only: ["pip-3"], waitUntil: null });
    expect(subset.data.participants.filter((p: any) => p.kind === "agent").map((p: any) => p.handle)).toEqual(["pip-3"]);
    await api("POST", "/huddles/" + subset.data.id + "/close", {});
    const cliStart = await d.cli([
      "huddle",
      "roles",
      "start",
      JSON.stringify({
        ticketId,
        roster: [{ botId, role: "Writer", prompt: "CUSTOM_JOB", focus: "TICKET_FOCUS" }],
        waitUntil: new Date(Date.now() + 60000).toISOString(),
      }),
    ]);
    expect(cliStart.code).toBe(0);
    const cliRoom = JSON.parse(cliStart.stdout);
    const cliAdded = await d.cli(["huddle", "roles", "add", cliRoom.id, JSON.stringify({ botId, roleId: "editor" })]);
    expect(JSON.parse(cliAdded.stdout).added[0].handle).toBe("pip-1");
    const draft = (await api("POST", "/huddles/" + cliRoom.id + "/generic-squad", {})).data.setup;
    expect(draft.roster[0]).toMatchObject({ botId, role: "Writer", prompt: "CUSTOM_JOB" });
    expect(JSON.stringify(draft)).not.toMatch(/PIP_SOUL|TICKET_|PRIVATE_JOB_/);
    const edit = await api("PUT", "/huddle-templates/again", draft);
    expect(edit.status).toBe(200);
    expect(edit.data.roster[0].prompt).toBe("CUSTOM_JOB");
    expect(edit.data.roster[1].roleId).toBe("editor");
    await api("POST", "/huddles/" + cliRoom.id + "/close", {});
    const fresh = await ticket();
    expect((await api("POST", "/tickets/" + fresh + "/chat", { text: "FRESH_CHAT" })).status).toBe(202);
    await until(async () => runs().some((r: any) => JSON.stringify(r).includes("FRESH_CHAT")), 20000, "ordinary chat");
    for (const r of runs()) if (!JSON.stringify(r).includes("# Huddle")) expect(JSON.stringify(r)).not.toContain("PRIVATE_JOB_");
    const learned = await api("GET", "/learned");
    expect(learned.status).toBe(200);
    expect(learned.text).not.toContain("PRIVATE_JOB_");
    expect(privatePages()).toEqual(originalPages);
  } finally {
    await d.stop();
    rmSync(heard, { force: true });
  }
}, 120000);
