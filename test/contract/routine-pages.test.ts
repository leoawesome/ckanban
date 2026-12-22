import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startLegacyDaemon } from "./legacy-team";

test("routine pages bound each board read and locate later details", async () => {
  const d = await startLegacyDaemon();
  try {
    await d.api("POST", "/api/profiles", { name: "Studio", path: d.project });
    const get = async (part: string) => (await d.api("GET", "/api/profiles/studio/" + part)).data as any;
    for (const kind of ["schedules", "loops", "jobs"]) {
      const dir = join(d.home, "profiles", "studio", kind);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 41; i++) {
        const id = "a" + i;
        const createdAt = new Date(Date.now() + i * 60000).toISOString();
        writeFileSync(join(dir, id + ".json"), JSON.stringify({
          id, createdAt, name: "Task " + i, enabled: false, cron: "0 9 * * *", body: "detail",
          at: new Date(Date.now() + (100 + i) * 60000).toISOString(), sourceTicketId: i ? "east" : "west",
          state: "scheduled", action: { kind: "command", command: "true" },
        }));
      }
    }
    const sizes = await Promise.all(["schedules", "loops", "jobs"].map(async kind => {
      const page = await get(kind + "?offset=0&finishedDays=7");
      return page.rows?.length ?? page.length;
    }));
    expect(sizes).toEqual([20, 20, 20]);
    for (const kind of ["schedules", "loops", "jobs"]) {
      const first = await get(kind + "?offset=0&finishedDays=7");
      expect(first.rows?.length ?? first.length).toBe(20);
      expect(first.total).toBe(41);
      const last = await get(kind + "?offset=40");
      expect(last.rows.map((r: any) => r.id)).toEqual(["a40"]);
      if (kind !== "jobs") {
        expect(first.rows[1].body).toBeUndefined();
        const linked = await get(kind + "?offset=0&selected=a33");
        expect(linked.offset).toBe(20);
        expect(linked.detail.body).toBe("detail");
      }
    }
    expect((await get("jobs?offset=0&ticketId=west")).total).toBe(1);
    expect((await get("jobs?badges=east")).east.count).toBe(40);
    expect((await get("schedules?summary=1")).total).toBe(41);
    expect((await get("schedules?offset=20&listOnly=1")).detail).toBeNull();
    expect((await get("schedules?detail=a35")).name).toBe("Task 35");
    expect((await get("loops?detail=a35")).body).toBeUndefined();
    expect((await d.api("DELETE", "/api/profiles/studio/schedules/a40")).status).toBe(204);
    expect((await get("schedules?offset=40")).offset).toBe(20);

    // Separate finished totals span pages and omit jobs beyond seven days.
    for (let i = 0; i < 22; i++) {
      const id = "f" + i;
      const updatedAt = new Date(Date.now() - (i === 21 ? 8 * 86400000 : i * 60000)).toISOString();
      const write = (kind: string, row: object) => writeFileSync(join(d.home, "profiles", "studio", kind, id + ".json"),
        JSON.stringify({ id, name: id, createdAt: updatedAt, updatedAt, ...row }));
      write("jobs", { state: "done", at: updatedAt, sourceTicketId: "east" });
      write("schedules", { cron: "0 9 1 1 *", enabled: false, lastFiredAt: updatedAt });
    }
    expect((await get("jobs?offset=0&ticketId=east")).finished).toBe(21);
    const done = await get("jobs?offset=20&finished=1");
    expect(done.rows.map((r: any) => r.id)).toEqual(["f20"]);
    const batch = await get("schedules?offset=0&finished=1");
    expect(batch.total).toBe(22);
    expect(batch.batch).toBe((await get("schedules?offset=40")).batch);
    expect(batch.rows.length).toBe(20);
    for (const row of batch.rows) {
      expect((await d.api("DELETE", "/api/profiles/studio/schedules/" + row.id)).status).toBe(204);
    }
    const remaining = await get("schedules?offset=0&finished=1");
    expect(remaining.batch).toBe(batch.next);
    expect(remaining.rows.map((r: any) => r.id)).toEqual(["f20", "f21"]);
    expect((await get("schedules")).length).toBe(42);
  } finally {
    await d.stop();
  }
}, 60000);

test("the all-boards list adds up every board, pages across them and changes only the named board's item", async () => {
  const d = await startLegacyDaemon();
  try {
    const boards = ["studio", "garden", "attic"];
    const put = (board: string, kind: string, id: string, row: object = {}) => {
      const dir = join(d.home, "profiles", board, kind);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, id + ".json"), JSON.stringify({
        id, name: `${board} ${id}`, createdAt: new Date(1.8e12 + parseInt(id.slice(1)) * 1000).toISOString(), enabled: false, cron: "0 9 * * *",
        title: id, body: "from " + board, mode: "auto", at: new Date(Date.now() + 3600000).toISOString(), state: "scheduled",
        action: { kind: "command", command: "true" }, ...row,
      }));
    };
    for (const name of ["Studio", "Garden", "Attic"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    // The same ids on two boards; the third has none.
    for (const kind of ["schedules", "loops", "jobs"]) {
      for (let i = 0; i < 25; i++) put("studio", kind, "a" + i);
      for (let i = 0; i < 3; i++) put("garden", kind, "a" + i);
    }
    const get = async (q: string) => (await d.api("GET", "/api/routines?" + q)).data as any;
    for (const kind of ["schedules", "loops", "jobs"]) {
      const seen: string[] = [];
      for (let offset = 0; offset < 28; offset += 20) {
        const page = await get(`kind=${kind}&offset=${offset}`);
        expect(page.total).toBe(28);
        expect(page.rows.length).toBe(offset ? 8 : 20);
        seen.push(...page.rows.map((r: any) => r.board + "/" + r.id));
      }
      const own: string[] = [];
      for (const board of boards) for (let offset = 0, total = 1; offset < total; offset += 20) {
        const page = (await d.api("GET", `/api/profiles/${board}/${kind}?offset=${offset}`)).data as any;
        total = page.total;
        own.push(...page.rows.map((r: any) => board + "/" + r.id));
      }
      expect(seen).toEqual(own);
      const counts = await get(`kind=${kind}&counts=1`);
      expect(counts.rows).toBeUndefined();
      expect(counts.boards.map((b: any) => [b.slug, b.name, b.total])).toEqual([["studio", "Studio", 25], ["garden", "Garden", 3], ["attic", "Attic", 0]]);
    }
    // An id both boards have opens on the board asked for, on its own page.
    for (const kind of ["schedules", "loops"]) {
      const page = await get(`kind=${kind}&offset=0&board=garden&selected=a1`);
      expect([page.offset, page.detail.board, page.detail.body]).toEqual([20, "garden", "from garden"]);
      expect((await get(`kind=${kind}&offset=0&listOnly=1`)).detail).toBeNull();
    }
    // Resume and edit one board's item: the other board's twin stays as it was.
    const twin = async () => ((await d.api("GET", "/api/profiles/studio/schedules")).data as any[]).find(s => s.id === "a1");
    const before = await twin();
    expect((await d.api("PATCH", "/api/profiles/garden/schedules/a1", { enabled: true, name: "Water plants" })).status).toBe(200);
    const row = (await get("kind=schedules&offset=20")).rows.find((r: any) => r.board === "garden" && r.id === "a1");
    expect([row.name, row.enabled]).toEqual(["Water plants", true]);
    expect(await twin()).toEqual(before);
    // One board that can't be read is named; the others still answer.
    rmSync(join(d.home, "profiles", "garden", "loops"), { recursive: true });
    writeFileSync(join(d.home, "profiles", "garden", "loops"), "not a folder");
    const partial = await get("kind=loops&offset=0");
    expect(partial.total).toBe(25);
    expect(partial.boards.filter((b: any) => b.error).map((b: any) => b.slug)).toEqual(["garden"]);
    expect((await d.api("GET", "/api/profiles/garden/loops?offset=0")).status).toBe(500);
    // Less used boards come last, as in the board picker.
    await d.api("PATCH", "/api/profiles/studio", { lessUsed: true });
    expect((await get("kind=schedules&counts=1")).boards.map((b: any) => b.slug)).toEqual(["garden", "attic", "studio"]);
    expect((await d.api("GET", "/api/routines?kind=tickets")).status).toBe(400);
  } finally {
    await d.stop();
  }
}, 60000);
