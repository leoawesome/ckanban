import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test, setSystemTime } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { JobRow } = await import("./Jobs");

const kl = "Asia/Kuala_Lumpur";
const ny = "America/New_York";
const future = "2099-01-01T01:00:23.456Z";
const suggestion = "2030-11-03T06:30:00.000Z";
for (const [name, tz, originalAt, edit, offset, expected] of [
  ["unchanged", kl, future, "", "+08:00", ""],
  ["edited", kl, future, "2099-01-01T10:30", "+08:00", "2099-01-01T02:30:00.000Z"],
  ["overdue in repeated minute", ny, "2030-11-03T05:30:00.000Z", "", "-05:00", suggestion],
  ["overdue yesterday", ny, "2030-11-02T05:30:00.000Z", "", "-05:00", suggestion],
  ["first occurrence", ny, "2030-11-03T05:31:23.456Z", "", "-04:00", ""],
  ["second occurrence", ny, "2030-11-03T06:31:23.456Z", "", "-05:00", ""],
  ["new repeated time", ny, future, "2030-11-03T01:45", "-04:00", "2030-11-03T05:45:00.000Z"],
  ["external change", kl, future, "2099-01-01T10:30", "+08:00", ""],
] as const) {
  test(`Change time: ${name}`, async () => {
    const zone = process.env.TZ;
    process.env.TZ = tz;
    setSystemTime(new Date("2030-11-03T05:30:30Z"));
    const original = globalThis.fetch;
    const writes: unknown[] = [];
    globalThis.fetch = (async (_: unknown, init: RequestInit) => {
      writes.push([init.method, JSON.parse(String(init.body))]);
      return Response.json({});
    }) as typeof fetch;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = async (at: string) => {
      const job = { id: "demo", name: "Morning", at, state: "scheduled",
        action: { kind: "ticket", title: "Demo" } } as import("../../lib/api").Job;
      await act(async () => root.render(createElement(JobRow, { slug: "qa", job, tickets: [], onOpenTicket() {} })));
    };
    const click = (label: string) => act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!.click());
    const submit = () => act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    try {
      await render(originalAt);
      await click("Change time");
      const input = host.querySelector("input")!;
      if (tz === kl) expect(input.value).toBe("2099-01-01T09:00");
      if (expected === suggestion) expect(input.value).toBe("2030-11-03T01:30");
      if (edit) await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, edit);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (name === "external change") {
        await render("2099-01-01T04:00:00.000Z");
        expect(host.querySelector("input")!.value).toBe(edit);
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed");
        expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
        await submit();
        expect(writes).toEqual([]);
        await click("Use latest time");
        expect(host.querySelector("input")!.value).toBe("2099-01-01T12:00");
      }
      const label = host.querySelector("label")!.textContent;
      await submit();
      expect(writes).toEqual(expected ? [["PATCH", { at: expected }]] : []);
      expect(label).toContain("UTC" + offset);
      expect(host.querySelector("form")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = original;
      setSystemTime();
      if (zone) process.env.TZ = zone;
      else delete process.env.TZ;
    }
  });
}
