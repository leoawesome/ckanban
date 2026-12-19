import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { MemoryView } from "../../lib/api";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { MemoryLines } = await import("./MemoryTab");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

test("phone memory keeps a separate source action only for linked corrections with a handler", async () => {
  const style = document.createElement("style");
  style.textContent = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  document.head.append(style);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const view = { cap: 1, lines: [
    { id: "1", text: "Note", source: { kind: "user" } },
    { id: "2", text: "Older correction", source: { kind: "ticket", ticket: "t_old" } },
  ] } as MemoryView;
  const render = (onOpenTicket?: (id: string) => void) => flushSync(() => root.render(
    <MemoryLines slug="sample" name="_all" view={view} onChanged={() => {}} onOpenTicket={onOpenTicket} />
  ));
  try {
    render();
    expect(host.querySelector(".tp-mline-src")).toBeNull();
    const opened: string[] = [];
    render(id => opened.push(id));
    const links = host.querySelectorAll<HTMLButtonElement>(".tp-mline-src");
    expect(links.length).toBe(1);
    const button = links[0]!;
    expect(getComputedStyle(button).display).not.toBe("none");
    expect(getComputedStyle(button).gridRow).toBe("2");
    button.click();
    expect(opened).toEqual(["t_old"]);
    expect(host.querySelector("[role=dialog]")).toBeNull();
  } finally {
    root.unmount();
    host.remove();
    style.remove();
  }
});

test("the individual memory sheet stays in phone history but yields to its source ticket", async () => {
  const { Modal } = await import("../../components/Modal");
  const { keptLayers } = await import("../../app/backEntry");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (covered: boolean) => flushSync(() => root.render(
    <Modal title="Memory" onClose={() => {}} covered={covered}>Correction</Modal>
  ));
  try {
    render(false);
    const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
    expect(keptLayers(history.state)).toHaveLength(1);
    render(true);
    expect(overlay.hidden).toBe(true);
    render(false);
    expect(host.querySelector(".modal-overlay")).toBe(overlay);
    expect(overlay.hidden).toBe(false);
  } finally {
    root.unmount();
    host.remove();
  }
});
