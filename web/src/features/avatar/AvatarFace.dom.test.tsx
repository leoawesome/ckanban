import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pending: ((v: object) => void)[] = [];
mock.module("../../lib/api", () => ({
  req: () => new Promise<object>(resolve => pending.push(resolve)),
}));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { loadAvatars, saveAvatar, useAvatar } = await import("./AvatarFace");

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
