import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuestionsForm } = await import("./QuestionsForm");

const questions = [
  { question: "A color?", multiSelect: false, options: [{ label: "Blue" }, { label: "Red" }] },
  { question: "Where?", multiSelect: false, options: [{ label: "Office" }, { label: "Home" }] },
];
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

async function mount(width: number, count = 2) {
  window.happyDOM.setInnerWidth(width);
  const onSubmit = mock((_text: string) => {});
  const onClose = mock(() => {});
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(createElement(QuestionsForm, { questions: questions.slice(0, count), answered: false, disabled: false, onSubmit, onClose }));
  });
  return { onSubmit, onClose };
}

const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(() => { find(selector).click(); });

async function press(selector: string | HTMLElement, key = "Enter", init: KeyboardEventInit = {}) {
  const target = typeof selector === "string" ? find(selector) : selector;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.focus();
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

// Follow focus as a held key does. Synthetic events need the native click simulated.
async function repeatEnter() {
  const target = document.activeElement as HTMLElement;
  const prevented = await press(target, "Enter", { repeat: true });
  if (!prevented && target.matches("button")) await act(async () => { target.click(); });
  return prevented;
}

for (const width of [1280, 390]) {
  const change = width === 390 ? ".qcheck-change" : ".qsummary button";
  test(`Enter on the first review question edits without sending at ${width}px`, async () => {
    const { onSubmit } = await mount(width);
    click(".qopt");
    click(".qmain");
    click(".qopt");
    click(".qmain");
    click(change);
    click(".qopt:nth-child(2)");
    click(".qmain");
    click(".qmain");
    expect(find(".qbody").textContent).toContain("Red");
    expect(find(".qbody").textContent).toContain("Office");
    const prevented = await press(change);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(prevented).toBe(false);
    click(change);
    expect(document.activeElement).toBe(find(".qcard"));
    const steps = [];
    for (let i = 0; i < 3; i++) {
      await repeatEnter();
      steps.push(document.querySelector(".qquestion")?.textContent);
    }
    expect(onSubmit).not.toHaveBeenCalled();
    expect(steps).toEqual(["A color?", "A color?", "A color?"]);
  });
}

for (const key of ["Enter", " "]) {
  test(`buttons keep native activation for ${JSON.stringify(key)}`, async () => {
    const { onSubmit, onClose } = await mount(1280);
    // Synthetic key events have no browser default. Click only after checking it was allowed.
    async function activate(selector: string) {
      expect(await press(selector, key)).toBe(false);
      click(selector);
    }
    await activate(".qstep:nth-child(2)");
    await activate(".qback");
    await activate(".qopt:nth-child(2)");
    await activate(".qmain");
    await activate(".qopt");
    await activate(".qmain");
    await activate(".qclose");
    await act(async () => {});
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    await activate(".qmain");
    await act(async () => {});
    expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Red\n- Where? → Office"]]);
  });
}

test("card shortcuts and answer field Enter stay separate", async () => {
  const { onSubmit } = await mount(1280);
  await press(".qcard", "2");
  await press(".qcard");
  await press(".qcard", "1");
  expect(await press("textarea", "Enter", { shiftKey: true })).toBe(false);
  expect(await press("textarea", "Enter", { isComposing: true })).toBe(false);
  expect(await press("textarea")).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  await press(".qcard");
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Red\n- Where? → Office"]]);
});

test("one question still sends the chosen answer immediately", async () => {
  const { onSubmit } = await mount(1280, 1);
  expect(await press(".qopt")).toBe(false);
  await act(async () => { click(".qopt"); });
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Blue"]]);
});

test("held Send cannot retry a failure or duplicate a successful retry", async () => {
  const { onSubmit } = await mount(1280);
  click(".qmain");
  click(".qmain");
  for (const attempt of [1, 2]) {
    const response = Promise.withResolvers<void>();
    onSubmit.mockImplementationOnce(() => response.promise);
    expect(await press(".qmain")).toBe(false);
    await act(async () => { click(".qmain"); });
    expect(await press(".qmain", "Enter", { repeat: true })).toBe(true);
    await act(async () => {
      if (attempt === 1) response.reject(new Error("offline"));
      else response.resolve();
    });
    find(".qmain").focus();
    const prevented = await repeatEnter();
    expect(onSubmit).toHaveBeenCalledTimes(attempt);
    expect(prevented).toBe(true);
  }
});

test("held Enter cannot activate Skip or an option", async () => {
  const { onClose, onSubmit } = await mount(1280, 1);
  for (const selector of [".qclose", ".qopt"]) {
    find(selector).focus();
    expect(await repeatEnter()).toBe(true);
  }
  expect(onClose).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
});

test("held Enter cannot advance the card", async () => {
  const { onSubmit } = await mount(1280);
  await press(".qcard");
  await repeatEnter();
  expect(find(".qbody").textContent).toContain("Home");
  expect(onSubmit).not.toHaveBeenCalled();
});

test("held Enter cannot submit a textarea", async () => {
  const { onSubmit } = await mount(1280);
  await press(".qcard");
  await press(".qcard");
  expect(await press("textarea", "Enter", { repeat: true, shiftKey: true })).toBe(false);
  expect(await press("textarea", "Enter", { repeat: true, isComposing: true })).toBe(false);
  expect(await repeatEnter()).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  await press("textarea");
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

for (const width of [1280, 390]) {
  test(`long descriptions show in full with no More button at ${width}px`, async () => {
    window.happyDOM.setInnerWidth(width);
    const long = `${"A long description that explains the choice. ".repeat(8)}The end.`;
    const onSubmit = mock((_text: string) => {});
    const onPreview = mock((_mockup: string, _step: number) => {});
    const form = [{ question: "Which one?", multiSelect: true, options: [
      { label: "Plain", description: long },
      { label: "Drawn", description: long, mockup: "a.html" },
    ] }];
    root = createRoot(document.body.appendChild(document.createElement("div")));
    // Preview has two forms: a pop-up (loadMockup) and the Outputs tab (onPreview).
    for (const preview of [{ onPreview }, { loadMockup: async () => "<p>Mockup</p>" }]) {
      await act(async () => {
        root.render(createElement(QuestionsForm, { questions: form, answered: false, disabled: false, onSubmit, ...preview }));
      });
      const names = [...document.querySelectorAll("button")].map((b) => b.textContent!.trim());
      expect(names.filter((n) => /^(More|Less)$/.test(n))).toEqual([]);
      expect(names.filter((n) => n === "Preview")).toHaveLength(1);
      expect([...document.querySelectorAll(".qdesc")].map((d) => d.textContent)).toEqual([long, long]);
    }
    await press(".qcard", "2");
    expect(find(".qopt.on .qlabel").textContent).toBe("Drawn");
  });
}
