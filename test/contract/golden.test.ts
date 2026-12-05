import { describe, expect, test } from "bun:test";
import { dropRunTemp } from "./golden";

describe("dropRunTemp", () => {
  test("drops a run temp folder with the server's srv- level", () => {
    const t = "/var/folders/x/T/ckanban-runs/srv-a8bab8518dce060e/kanban-t_20261205_4154-afdf85dc/out.txt";
    expect(dropRunTemp(t)).toBe("/var/folders/x/T/ckanban-runs/run/out.txt");
  });

  test("drops a run temp folder without the srv- level", () => {
    const t = '"cwd":"/var/folders/x/T/ckanban-runs/kanban-t_20261205_4154-afdf85dc","n":1';
    expect(dropRunTemp(t)).toBe('"cwd":"/var/folders/x/T/ckanban-runs/run","n":1');
  });

  test("leaves the ticket id out either way", () => {
    expect(dropRunTemp("/T/ckanban-runs/srv-00aa/kanban-t_20261205_abcd-1 /T/ckanban-runs/kanban-t_20261205_abcd-2")).not.toContain("t_2026");
  });
});
