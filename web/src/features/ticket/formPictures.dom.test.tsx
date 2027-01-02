// Pictures in a question form's answers, through the form itself (happy-dom): adding, removing, sending, failing, and
// what stays when the user goes elsewhere meanwhile. The upload is a stand-in the test answers.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { loadSaved } = await import("../../lib/drafts");
const { QuestionsForm } = await import("./QuestionsForm");
type Props = Parameters<typeof QuestionsForm>[0];

const src = (n: number) => `/api/attachments/${String(n).padStart(32, "0")}.png`;
const md = (n: number) => `![image](${src(n)})`;
const cakes = { question: "Which cake?", multiSelect: false, options: [{ label: "Lemon", recommended: true }, { label: "Carrot" }] };
const where = { question: "Where?", multiSelect: false, options: [{ label: "Window" }, { label: "Counter" }] };

let ups: { name: string; signal: AbortSignal; ok: (n: number) => Promise<void>; fail: (why: string) => Promise<void> }[] = [];
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
const real = api.uploadAttachment;
beforeEach(() => {
  ups = [];
  api.uploadAttachment = ((file: File, signal: AbortSignal) => new Promise((yes, no) => {
    signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError")));
    ups.push({ name: file.name, signal, ok: async (n) => { yes({ url: src(n) }); await settle(); }, fail: async (why) => { no(new Error(why)); await settle(); } });
  })) as typeof api.uploadAttachment;
});
afterAll(() => { api.uploadAttachment = real; });

let root: ReturnType<typeof createRoot> | null = null;
let sent: string[] = [];
const leave = () => { act(() => root?.unmount()); root = null; document.body.replaceChildren(); };
afterEach(() => { leave(); localStorage.clear(); sessionStorage.clear(); });

async function show(props: Partial<Props> = {}, width = 1280) {
  act(() => window.happyDOM.setInnerWidth(width));
  if (!root) {
    sent = [];
    root = createRoot(document.body.appendChild(document.createElement("div")));
  }
  await act(async () => root!.render(createElement(QuestionsForm, { questions: [cakes], answered: false, disabled: false, onSubmit: (t: string) => { sent.push(t); }, ...props })));
}
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const el = (s: string) => all(s)[0];
const click = (s: string | HTMLElement) => act(async () => { (typeof s === "string" ? el(s) : s).click(); });
const main = () => el(".qmain") as HTMLButtonElement;
const picked = () => all('.qopt[aria-checked="true"] .qlabel').map((o) => o.firstChild!.textContent);
const picture = (name = "cake.png", type = "image/png") => new File(["x"], name, { type });
async function add(...files: File[]) {
  const input = el('.qbox input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function type(text: string) {
  const box = el("textarea.qother") as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const tiles = () => all(".qbox .draft-photo img").map((i) => i.getAttribute("src"));

test("words with a picture go out together, and nothing goes while it uploads", async () => {
  await show();
  await type("Like this\nbut taller");
  await add(picture());
  expect(main().disabled).toBe(true);
  expect(main().textContent).toBe("Uploading picture…");
  // A pick would send a one-question form at once: not while its picture is on its way.
  await click(all(".qopt")[1]);
  expect(sent).toEqual([]);
  await act(async () => { el(".qcard").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(sent).toEqual([]);
  await ups[0].ok(1);
  expect(tiles()).toEqual([src(1)]);
  await click(main());
  expect(sent).toEqual([`My answers:\n- Which cake? → Carrot; Like this\n  but taller\n  ${md(1)} (not your pick: Lemon)`]);
});

test("a picture alone is a whole answer: the option filled in beforehand gives way, and a pick beside it doesn't send", async () => {
  await show();
  expect(picked()).toEqual(["Lemon"]);
  await add(picture());
  await ups[0].ok(1);
  expect(picked()).toEqual([]);
  await click(all(".qopt")[0]);
  expect([picked(), sent]).toEqual([["Lemon"], []]);
  await click(all(".qopt")[0]);
  expect(picked()).toEqual([]);
  await click(main());
  expect(sent).toEqual([`My answers:\n- Which cake? → ${md(1)}`]);
});

test("several pictures, one taken out, one upload stopped", async () => {
  await show();
  await add(picture("a.png"), picture("b.png"), picture("c.png"));
  await ups[1].ok(2);
  await ups[0].ok(1);
  expect(tiles()).toEqual([src(2), src(1)]);
  await click('[aria-label="Remove photo 1"]');
  expect(tiles()).toEqual([src(1)]);
  expect(document.activeElement).toBe(el(".qbox-add"));
  await click('[aria-label="Cancel uploading photo 2"]');
  await settle();
  expect(ups[2].signal.aborted).toBe(true);
  expect(all(".form-error")).toEqual([]);
  await click(main());
  expect(sent).toEqual([`My answers:\n- Which cake? → ${md(1)}`]);
});

test("a failed upload and a wrong kind of file say so, and the rest of the form stays", async () => {
  await show();
  await type("Like this");
  await add(picture("a.png"), picture("menu.pdf", "application/pdf"));
  expect(ups.map((u) => u.name)).toEqual(["a.png"]);
  await ups[0].fail("the board has no room left");
  expect(el(".qbox .form-error").textContent).toBe("Not added: menu.pdf: only pictures can be added here (PNG, JPG, GIF or WebP); a.png: the board has no room left");
  expect((el("textarea.qother") as HTMLTextAreaElement).value).toBe("Like this");
  expect(main().disabled).toBe(false);
  await add(picture("a.png"));
  expect(all(".form-error")).toEqual([]);
  await ups[1].ok(1);
  await click(main());
  expect(sent[0]).toContain(`→ Like this\n  ${md(1)}`);
});

test("a pasted and a dropped picture go in; pasted words stay the browser's", async () => {
  await show();
  const fire = async (target: string, kind: string, on: string, files: File[]) => {
    const e = new Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(e, on, { value: { files, types: files.length ? ["Files"] : ["text/plain"], setData() {} } });
    await act(async () => { el(target).dispatchEvent(e); });
    return e.defaultPrevented;
  };
  expect(await fire("textarea.qother", "paste", "clipboardData", [picture("p.png")])).toBe(true);
  expect(await fire(".qbox", "drop", "dataTransfer", [picture("d.png")])).toBe(true);
  expect(await fire("textarea.qother", "paste", "clipboardData", [])).toBe(false);
  expect(ups.map((u) => u.name)).toEqual(["p.png", "d.png"]);
});

for (const width of [1280, 390]) {
  test(`each picture stays with its question, in the check too, and the note takes some (${width}px)`, async () => {
    await show({ questions: [cakes, where] }, width);
    await add(picture());
    // On to the next question while it uploads.
    await click(main());
    expect(tiles()).toEqual([]);
    await add(picture());
    await ups[1].ok(2);
    await click(main());
    expect(document.body.textContent).toContain("1 picture is uploading…");
    expect(main().disabled).toBe(true);
    await ups[0].ok(1);
    const rows = all(width === 390 ? ".qcheck li" : ".qsummary li");
    expect(rows.map((r) => [...r.querySelectorAll("img")].map((i) => i.getAttribute("src")))).toEqual([[src(1)], [src(2)]]);
    expect(document.body.textContent).not.toContain("![");
    expect(document.body.textContent).not.toContain("skipped");
    await add(picture());
    await ups[2].ok(3);
    await click(main());
    expect(sent).toEqual([`My answers:\n- Which cake? → ${md(1)}\n- Where? → ${md(2)}\n\n${md(3)}`]);
  });
}

test("a picture that arrives after the user left the ticket is there when they come back", async () => {
  const storageKey = "ckanban.qform.b.t_1.f";
  await show({ storageKey });
  await add(picture());
  leave();
  await ups[0].ok(1);
  expect(loadSaved<{ answers: unknown[] }>(localStorage, storageKey)!.answers).toEqual([{ picked: [], otherOn: false, other: "", photos: [src(1)] }]);
  await show({ storageKey });
  expect(tiles()).toEqual([src(1)]);
  // Asked again after a typed message: it goes along, also one that is still uploading then.
  await add(picture());
  await show({ storageKey, replied: true });
  leave();
  await show({ storageKey: "ckanban.qform.b.t_1.g", questions: [where, cakes], earlier: { key: storageKey, questions: [cakes] } });
  await click(main());
  expect(tiles()).toEqual([src(1)]);
  await ups[1].ok(2);
  expect(tiles()).toEqual([src(1), src(2)]);
});

test("a reload in the middle of an upload says so", async () => {
  const storageKey = "ckanban.qform.b.t_1.r";
  sessionStorage.setItem(`${storageKey}.uploading`, JSON.stringify([JSON.stringify(["Which cake?", ["Lemon", "Carrot"]])]));
  await show({ storageKey });
  expect(el(".qbox .form-error").textContent).toContain("Add it again");
});

test("the answered form, and one taken back unsent, show tiles that open large, never the link", async () => {
  const path = `/Users/me/.data/attachments/${String(1).padStart(32, "0")}.png`;
  await show({ answered: true, answer: `My answers:\n- Which cake? → Carrot; two\nlines`.replace("\nlines", `\n  lines\n  ![image](${path}) (not your pick: Lemon)\n\nThanks\n${md(2)}`) });
  expect(el(".qa-a").textContent).toBe("Carrot; two\nlines");
  expect(el(".qa-note").textContent).toBe("Also: Thanks");
  expect(all(".qphotos img").map((i) => i.getAttribute("src"))).toEqual([src(1), src(2)]);
  await click(".qa-a .qthumb");
  expect(el(".photo-modal")).toBeTruthy();
  leave();
  const storageKey = "ckanban.qform.b.t_1.s";
  await show({ storageKey });
  await add(picture());
  await ups[0].ok(1);
  await show({ storageKey, closed: true, why: "Baked already" });
  expect((el("details.qcard") as HTMLDetailsElement).open).toBe(true);
  expect(el(".qa-unsent").textContent).toBe("Your answer, not sent:");
  expect(el(".qa-unsent img").getAttribute("src")).toBe(src(1));
});

test("a computer keeps one picture button beside the words", async () => {
  await show();
  expect(all(".qbox-line > .qother + .qbox-add").map(b => b.getAttribute("aria-label"))).toEqual(["Add a picture"]);
  expect(all(".qbox-tools, .qbox-add")).toHaveLength(1);
});

test("only a touch phone gets a camera beside the answer's gallery, and photos wait for Send", async () => {
  Object.defineProperty(window.navigator, "maxTouchPoints", { value: 0, configurable: true });
  try {
    await show({}, 390);
    expect(all('[aria-label="Take a photo"], input[capture]')).toHaveLength(0);
    Object.defineProperty(window.navigator, "maxTouchPoints", { value: 1 });
    await show({}, 391);
    const camera = el('.qbox [aria-label="Take a photo"]');
    const row = el(".qbox-line > .qother + .qbox-tools");
    expect(row?.firstElementChild === camera).toBe(true);
    await click(row);
    expect(document.activeElement === el(".qother")).toBe(true);
    expect(camera?.nextElementSibling?.getAttribute("aria-label")).toBe("Add a picture");
    expect(el(".qbox input:not([capture])").getAttribute("accept")).toBe("image/*");
    await type("This size");
    await click(camera);
    const input = el("input[capture]") as HTMLInputElement;
    expect(input.getAttribute("capture")).toBe("environment");
    expect(input.accept).toBe("image/*");
    expect(input.multiple).toBe(false);
    await act(async () => { input.dispatchEvent(new Event("cancel")); });
    expect(el("input[capture]")).toBeUndefined();
    for (const n of [1, 2]) {
      await click(el('.qbox [aria-label="Take a photo"]'));
      const input = el("input[capture]") as HTMLInputElement;
      await act(async () => window.happyDOM.setInnerWidth(844));
      expect(all('[aria-label="Take a photo"]')).toHaveLength(0);
      if (n === 2) await act(async () => window.happyDOM.setInnerWidth(390));
      Object.defineProperty(input, "files", { value: [picture()], configurable: true });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(main().disabled).toBe(true);
      await ups[n - 1].ok(n);
      await act(async () => window.happyDOM.setInnerWidth(390));
    }
    expect(tiles()).toEqual([src(1), src(2)]);
    expect((el("textarea.qother") as HTMLTextAreaElement).value).toBe("This size");
    expect(sent).toEqual([]);
    await show({}, 1280);
    expect(all('[aria-label="Take a photo"], input[capture]')).toHaveLength(0);
  } finally {
    Reflect.deleteProperty(window.navigator, "maxTouchPoints");
  }
});
