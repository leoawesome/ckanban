import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const writes: unknown[] = [];
const pending: ((v: object) => void)[] = [];
mock.module("../../lib/api", () => ({
  req: (method: string, path: string, body: unknown) => {
    if (method === "PUT") writes.push({ path, body });
    return new Promise<object>(resolve => pending.push(resolve));
  },
}));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { copyHistoricFaces, loadAvatars, saveAvatar, useAvatar } = await import("./AvatarFace");

test("a delayed refresh cannot undo a newer read or an optimistic pick", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Face() { return useAvatar("qa").animal; }
  const answer = (animal: string) => ({ qa: { animal } });
  try {
    await act(async () => root.render(createElement(Face)));
    const first = pending.shift()!;
    const newer = loadAvatars(true);
    await act(async () => { pending.shift()!(answer("fox")); await newer; });
    await act(async () => first(answer("owl")));
    expect(document.body.textContent).toBe("fox");
    const delayed = loadAvatars(true);
    let save!: ReturnType<typeof saveAvatar>;
    await act(async () => { save = saveAvatar("qa", { animal: "bear", tile: "mint" }); });
    await act(async () => { pending.shift()!(answer("fox")); await delayed; });
    expect(document.body.textContent).toBe("bear");
    await loadAvatars(true);
    expect(pending).toHaveLength(1);
    await act(async () => { pending.shift()!(answer("bear")); await save; });
    expect(document.body.textContent).toBe("bear");
    await act(async () => pending.shift()!(answer("cat")));
    expect(document.body.textContent).toBe("cat");
  } finally {
    await act(async () => root.unmount());
  }
});

test("copy hidden original once, keep saved ID choices, skip unrelated teammates", async () => {
  const id = "a".repeat(32);
  const picked = "b".repeat(32);
  const data = { [picked]: { tile: "sky" }, codex: { animal: "cat" } };
  const read = loadAvatars(true);
  pending.shift()!(data);
  await read;
  writes.length = 0;
  const team = {
    teammates: [{ botId: picked, origin: "claude" }, { botId: "c".repeat(32), origin: null }],
    legacyOwners: [{ botId: id, origin: "codex", hidden: true }],
  } as unknown as import("../../lib/api/types/huddle").Teammates;
  const copy = copyHistoricFaces(team);
  await Promise.resolve();
  expect(writes).toEqual([{ path: "/api/avatars/" + id + "?faces=2", body: { animal: "cat", tile: "mint", expectedFace: null, origin: "codex", expectedSource: data.codex } }]);
  pending.shift()!({ ...data, [id]: { animal: "cat", tile: "mint" } });
  await copy;
  await copyHistoricFaces(team);
  expect(writes.length).toBe(1);
});
