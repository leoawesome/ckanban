import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { uploadOnFetch } from "../lib/uploadOnFetch";
import { until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
uploadOnFetch();
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = (selector: string) => document.querySelector<HTMLElement>(selector);

for (const pending of [false, true]) test("Back under New ticket preserves " + (pending ? "a pending save and recovery" : "the draft"), async () => {
  history.replaceState(null, "", "#/east");
  const at = new Date().toISOString();
  const ticket = { id: "t_one", title: "Quartz", status: "backlog", tags: [], createdAt: at, updatedAt: at, body: "" };
  const attachment = "/api/attachments/" + "a".repeat(32) + ".txt";
  const photos = ["b", "c"].map(c => "/api/attachments/" + c.repeat(32) + ".png");
  const uploads = [attachment, ...photos];
  const original = globalThis.fetch;
  const posts: { input: unknown; reply: (r: Response) => void }[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (url === "/api/profiles") return Response.json(["east", "west"].map(slug => ({ slug, name: slug, path: "/" + slug })));
    if (url.endsWith("/teammates")) return Response.json({ default: "a".repeat(32), teammates: [
      { name: "a".repeat(32), botId: "a".repeat(32), handle: "pip", label: "Pip", runsOn: { ai: "claude" }, canWork: true, isDefault: true },
    ] });
    if (url === "/api/attachments") return Response.json({ url: uploads.shift() });
    if (url === "/api/profiles/east/tickets" && init?.method === "POST")
      return new Promise<Response>(reply => posts.push({ input: JSON.parse(String(init.body)), reply }));
    if (url.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    if (url.endsWith("/tickets/t_one")) return Response.json(ticket);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await wait(() => !!get(".card"));
    location.hash = "#/east/t_one";
    await wait(() => !!get("aside.panel"));
    get("aside.panel")!.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", bubbles: true }));
    await wait(() => !!get("#new-ticket-note"));
    const note = get("#new-ticket-note") as HTMLTextAreaElement;
    const title = get("#new-ticket-title") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "First");
    title.dispatchEvent(new Event("input", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Details");
    note.dispatchEvent(new Event("input", { bubbles: true }));
    note.dispatchEvent(Object.assign(new Event("drop", { bubbles: true }), {
      dataTransfer: { files: [new File(["abc"], "plan.txt", { type: "text/plain" })] },
    }));
    get('.new-ticket-modal [aria-label="Model and effort"]')!.click();
    get(".new-ticket-modal .segmented button:last-of-type")!.click();
    const save = () => get(".new-ticket-actions .ghost") as HTMLButtonElement;
    await wait(() => !!get(".new-ticket-modal .file-card") && !save().disabled);
    note.setSelectionRange(3, 3);
    note.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), {
      clipboardData: { files: ["one", "two"].map(name => new File([name], name + ".png", { type: "image/png" })) },
    }));
    await wait(() => !!get('[aria-label="Open photo 2"]') && !save().disabled);
    expect(note.value).toBe("Det\n[Image 1]\n[Image 2]\nails");
    const edit = (text: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, text);
      note.dispatchEvent(new Event("input", { bubbles: true }));
    };
    edit(note.value.replace("Det", "Before").replace("ails", "After"));
    if (pending) {
      get('[aria-label="Remove photo 1"]')!.click();
      await wait(() => !get('[aria-label="Open photo 2"]'));
      save().click();
      await wait(() => posts.length === 1);
    }
    history.back();
    await wait(() => location.hash === "#/east");
    await wait(() => !note.isConnected || !get("aside.panel"));
    expect(location.hash).toBe("#/east");
    if (pending) posts[0].reply(Response.json({ error: "Try again" }, { status: 503 }));
    expect(get("#new-ticket-note") === note).toBe(true);
    expect(!!get("aside.panel")).toBe(false);
    if (pending) {
      await wait(() => !!get(".new-ticket-modal .form-error") && !save().disabled);
      expect(document.activeElement === note).toBe(true);
    }
    expect(title.value).toBe("First");
    expect(note.value).toBe(pending ? "Before\n[Image 1]\nAfter" : "Before\n[Image 1]\n[Image 2]\nAfter");
    expect(get(".new-ticket-modal .file-card")?.textContent).toContain("plan.txt");
    expect(!!get(".new-ticket-run-panel")).toBe(true);
    expect(get(".new-ticket-modal .segmented .on")?.textContent).toContain("Just do it");
    save().click();
    await wait(() => posts.length === (pending ? 2 : 1));
    for (const post of posts) expect(post.input).toEqual({
      requestId: (posts[0].input as { requestId: string }).requestId,
      teammate: "a".repeat(32), title: "First", body: "Before\n" + photos.slice(pending ? 1 : 0).map(url => `![image](${url})`).join("\n") + "\nAfter\n[plan.txt](" + attachment + ")", status: "backlog", mode: "auto",
    });
    posts.at(-1)!.reply(Response.json({ ...ticket, id: "t_new", title: "First" }));
    await wait(() => !get("#new-ticket-note") && !!get('.card-title[title="First"]'));
    expect(location.hash).toBe("#/east");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
