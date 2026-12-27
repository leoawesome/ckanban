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

for (const mod of ["metaKey", "ctrlKey"]) {
  test(`the ticket's own shortcut (Shift+Enter with ${mod}) doesn't also send the form's answers`, async () => {
    const { onSubmit } = await mount(1280);
    await press(".qcard", "2");
    await press(".qcard");
    await press(".qcard", "1");
    await press(".qcard");
    await press(".qcard", "Enter", { [mod]: true, shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    await press(".qcard");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
}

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

/** A form with these questions; `seen` gets the arrow keys that get past it to the ticket panel's window listener. */
async function arrows(more: object = {}, qs: object[] = questions.slice(0, 1), width = 1280) {
  window.happyDOM.setInnerWidth(width);
  const onSubmit = mock((_text: string): void | Promise<unknown> => {});
  const seen: string[] = [];
  const listen = (e: KeyboardEvent) => { seen.push(`${e.altKey ? "Alt+" : ""}${e.key}`); };
  window.addEventListener("keydown", listen);
  stopListening = () => window.removeEventListener("keydown", listen);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (over: object = {}) => act(async () => {
    root.render(createElement(QuestionsForm, { questions: qs, answered: false, disabled: false, onSubmit, ...more, ...over } as Parameters<typeof QuestionsForm>[0]));
  });
  await render();
  return { onSubmit, seen, render };
}
let stopListening = () => {};
afterEach(() => { stopListening(); stopListening = () => {}; });

const at = () => {
  const e = document.activeElement as HTMLElement;
  return e.matches(".qcard") ? "form" : e.matches("textarea") ? "own" : e.querySelector(".qlabel")?.textContent ?? e.textContent;
};
const key = (k: string, init: KeyboardEventInit = {}) => press(document.activeElement as HTMLElement, k, init);
const type = (text: string) => act(async () => {
  const box = find("textarea.qother") as unknown as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const picked = () => [...document.querySelectorAll('.qopt[aria-checked="true"] .qlabel')].map((e) => e.textContent!.replace("Recommended", ""));

for (const multiSelect of [false, true]) {
  test(`Up and Down walk the answers and the own answer, and only that (${multiSelect ? "several picks" : "a pick sends"})`, async () => {
    const { onSubmit, seen } = await arrows({}, [{ ...questions[0], multiSelect }]);
    expect(at()).toBe("form");
    const before = picked(); // a pick-one question starts with its first answer picked
    const walk = [];
    for (const k of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp"]) {
      await key(k);
      walk.push(at());
    }
    expect(walk).toEqual(["Blue", "Red", "own", "own", "Red", "Blue", "Blue"]);
    expect(picked()).toEqual(before);
    expect(onSubmit).not.toHaveBeenCalled();
    // The empty field's own Down is a typing key, which the panel leaves alone.
    expect(seen).toEqual(["ArrowDown"]);
  });
}

test("Up from the form itself goes to the last stop", async () => {
  await arrows();
  await key("ArrowUp");
  expect(at()).toBe("own");
});

test("with text in the own answer the arrows stay with the cursor", async () => {
  await arrows();
  await act(async () => { find("textarea").focus(); });
  await type("Green");
  expect(await key("ArrowUp")).toBe(false);
  expect(at()).toBe("own");
});

test("arrows into own words beside a pick keep both, and Enter there goes on", async () => {
  const { onSubmit } = await arrows({}, questions);
  await act(async () => { find("textarea").focus(); });
  await type("Green");
  click(".qopt:nth-child(2)");
  await act(async () => { find(".qopt:nth-child(2)").focus(); });
  await key("ArrowDown");
  expect(at()).toBe("own");
  expect(picked()).toEqual(["Red"]);
  expect(find(".qother").classList.contains("on")).toBe(true);
  await key("Enter");
  expect(find(".qquestion").textContent).toBe("Where?");
  expect(onSubmit).not.toHaveBeenCalled();
});

const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

for (const width of [1280, 390]) {
  test(`one question: words then a pick sends nothing by itself, then both (${width}px)`, async () => {
    const { onSubmit } = await arrows({}, questions.slice(0, 1), width);
    await type("but darker");
    expect(picked()).toEqual([]); // the option filled in beforehand gives way
    click(".qopt:nth-child(2)");
    await settle();
    expect(picked()).toEqual(["Red"]);
    expect(find(".qother").classList.contains("on")).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    click(".qmain");
    await settle();
    expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Red; but darker"]]);
  });

  test(`three questions: a pick and words stay together through a reload and the check (${width}px)`, async () => {
    const qs = [...questions, { question: "When?", multiSelect: false, options: [{ label: "Now" }, { label: "Later" }] }];
    const storageKey = `ckanban.qform.t.${width}`;
    const { onSubmit } = await arrows({ storageKey }, qs, width);
    // Pick, then type. The form moves on after a bare pick: go back.
    click(".qopt");
    await settle(300);
    expect(find(".qquestion").textContent).toBe("Where?");
    click(".qback");
    act(() => root.unmount());
    await arrows({ storageKey, onSubmit }, qs, width);
    await type("but darker");
    expect(picked()).toEqual(["Blue"]);
    click(".qmain");
    // Type, then pick: nothing moves on.
    await type("at the back");
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(find(".qquestion").textContent).toBe("Where?");
    expect(picked()).toEqual(["Home"]);
    click(".qmain");
    click(".qmain");
    const shown = [...document.querySelectorAll(width === 390 ? ".qcheck-a" : ".qsummary li > span")].map((e) => e.textContent);
    expect(shown).toEqual(["Blue; but darker", "Home; at the back", "Now"]);
    click(".qmain");
    await settle();
    expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Blue; but darker\n- Where? → Home; at the back\n- When? → Now"]]);
    localStorage.clear();
  });
}

test("typing right after a tap on the phone stops the move to the next question", async () => {
  await arrows({}, questions, 390);
  click(".qopt:nth-child(2)");
  await type("but darker");
  await settle(300);
  expect(find(".qquestion").textContent).toBe("A color?");
  expect(picked()).toEqual(["Red"]);
});

test("number keys follow the same rule: with words the same digit picks and takes off, and nothing is sent", async () => {
  const { onSubmit } = await arrows();
  await type("but darker");
  await press(".qcard", "2");
  expect(picked()).toEqual(["Red"]);
  await press(".qcard", "2");
  expect(picked()).toEqual([]);
  await press(".qcard", "1");
  await press("textarea", "Enter");
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Blue; but darker"]]);
});

test("Use this design in the mockup pop-up keeps the words and sends nothing", async () => {
  const { onSubmit } = await arrows({ loadMockup: async () => "<p>Mockup</p>" }, [{ ...questions[0], options: [{ label: "Blue", mockup: "a.html" }, { label: "Red", mockup: "b.html" }] }]);
  await type("but darker");
  await act(async () => { document.querySelectorAll<HTMLElement>(".qpreview")[1].click(); });
  expect(find(".output-use").textContent).toBe("Use this design");
  await act(async () => { find(".output-use").click(); });
  expect(picked()).toEqual(["Red"]);
  expect(onSubmit).not.toHaveBeenCalled();
  click(".qmain");
  await settle();
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Red; but darker"]]);
});

test("a form saved by the page before this rule shows and sends the words it had set aside", async () => {
  const { signature } = await import("./questionForms");
  const qs = questions.slice(0, 1);
  const storageKey = "ckanban.qform.t.old";
  localStorage.setItem(storageKey, JSON.stringify({ v: { sig: signature(qs as Parameters<typeof signature>[0]), answers: [{ picked: ["Red"], otherOn: false, other: "but darker" }], step: 0, note: "" }, at: Date.now() }));
  const { onSubmit } = await arrows({ storageKey }, qs);
  expect(picked()).toEqual(["Red"]);
  expect(find(".qother").classList.contains("on")).toBe(true);
  click(".qmain");
  await settle();
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Red; but darker"]]);
  localStorage.clear();
});

test("a one-question card has no Back and says Enter sends", async () => {
  await arrows();
  expect(document.querySelector(".qback")).toBeNull();
  await type("but darker");
  expect(find(".qhint").textContent).toBe("1-9 to pick · Enter to send");
});

test("a card with more questions keeps Back", async () => {
  await arrows({}, questions);
  expect(document.querySelector(".qback")).not.toBeNull();
  expect(find(".qhint").textContent).toBe("1-9 to pick and go on");
});

test("from a Preview button the arrows go to the answers around it", async () => {
  await arrows({ onPreview: () => {} }, [{ ...questions[0], options: [{ label: "Blue", mockup: "a.html" }, { label: "Red", mockup: "b.html" }] }]);
  await act(async () => { find(".qpreview").focus(); });
  await key("ArrowDown");
  expect(at()).toBe("Red");
  await act(async () => { find(".qpreview").focus(); });
  await key("ArrowUp");
  expect(at()).toBe("Blue");
});

for (const width of [1280, 390]) {
  test(`on the last check the arrows only scroll at ${width}px`, async () => {
    const { seen, onSubmit } = await arrows({}, questions, width);
    click(".qmain");
    click(".qmain");
    expect(document.querySelector(".qopts")).toBeNull();
    for (const k of ["ArrowDown", "ArrowUp"]) {
      expect(await key(k)).toBe(false);
      expect(at()).toBe("form");
    }
    expect(seen).toEqual([]);
    expect(onSubmit).not.toHaveBeenCalled();
  });
}

test("Alt and arrow, J and K still reach the ticket panel", async () => {
  const { seen } = await arrows();
  await key("ArrowDown", { altKey: true });
  await key("j");
  await key("k");
  expect(seen).toEqual(["Alt+ArrowDown", "j", "k"]);
  expect(at()).toBe("form");
});

test("while the answer is on its way the arrows move nothing, and the form keeps the keyboard", async () => {
  let done = () => {};
  const { seen } = await arrows({ onSubmit: () => new Promise<void>((r) => { done = r; }) });
  await key("ArrowDown");
  click(".qopt"); // Enter on the focused answer: the browser's own click
  await act(async () => {});
  expect(find(".qmain").textContent).toBe("Sending…");
  expect(at()).toBe("form"); // the answer it was on is off now, which would drop the focus on the page
  await key("ArrowDown");
  expect(at()).toBe("form");
  expect(seen).toEqual([]);
  await act(async () => { done(); });
  await key("ArrowDown");
  expect(at()).toBe("Blue");
});

test("a form that is off because its teammate works doesn't change ticket either", async () => {
  const { seen, render } = await arrows();
  await key("ArrowDown");
  await render({ disabled: true });
  expect(at()).toBe("form");
  await key("ArrowDown");
  expect(at()).toBe("form");
  expect(seen).toEqual([]);
});

// Round 27 B: the AI took its question back (close_question).
async function settled(props: Record<string, unknown> = {}) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(createElement(QuestionsForm, { questions, answered: false, closed: true, why: "The build passed at 14:20", disabled: false, onSubmit() {}, onClose() {}, ...props }));
  });
}

test("a question the AI took back folds to why, with its questions and options still readable", async () => {
  await settled();
  const card = find("details.qcard") as HTMLDetailsElement;
  expect(card.open).toBe(false);
  expect(card.querySelector("summary")!.textContent).toBe("No longer needed: The build passed at 14:20");
  for (const words of ["A color?", "Blue", "Red", "Where?", "Office", "Home"]) expect(card.textContent).toContain(words);
  expect(card.textContent).not.toContain("not sent");
  expect(card.querySelector("button")).toBeNull();
});

test("Skip, and a close without a reason (an older board), still read Skipped", async () => {
  await settled({ why: undefined });
  expect(find(".qcard").textContent).toBe("Skipped");
});

test("what the user had picked and typed when the AI took it back stays on screen", async () => {
  const storageKey = "ckanban.qform.b.t_1.f";
  const props = { questions, answered: false, disabled: false, onSubmit() {}, onClose() {}, storageKey };
  window.happyDOM.setInnerWidth(1280);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(QuestionsForm, props)));
  click(".qopt");
  await act(async () => root.render(createElement(QuestionsForm, { ...props, closed: true, why: "Painted already" })));
  const card = find("details.qcard") as HTMLDetailsElement;
  expect(card.open).toBe(true);
  expect(card.textContent).toContain("Your answer, not sent: Blue");
  localStorage.clear();
});

for (const width of [1280, 390]) {
  test(`picks made before a typed message are there when the AI asks again (${width}px)`, async () => {
    const old = [...questions, { question: "When?", multiSelect: false, options: [{ label: "Now", recommended: true }, { label: "Later" }] }];
    const again = [old[0], old[1], { ...old[2], options: [{ label: "Now" }, { label: "Later", recommended: true }] }];
    const storageKey = `ckanban.qform.t.old${width}`;
    const earlier = { key: storageKey, questions: old };
    const { render } = await arrows({ storageKey }, old, width);
    await type("Green");
    // On its way (no key), then in the chat.
    await render({ replied: true, storageKey: undefined });
    await render({ replied: true });
    expect(find(".qcard-title").textContent).toBe("Replied in chat instead");
    act(() => root.unmount());
    const next = { storageKey: `ckanban.qform.t.new${width}`, earlier };
    await arrows(next, again, width);
    expect((find("textarea.qother") as unknown as HTMLTextAreaElement).value).toBe("Green");
    expect(picked()).toEqual([]);
    click(".qmain");
    click(".qmain");
    expect(picked()).toEqual(["Later"]);
    // From here on it is this form's own: what he changes now stays after leaving the ticket.
    click(".qback");
    click(".qback");
    await type("");
    click(".qopt");
    await settle(300);
    act(() => root.unmount());
    await arrows(next, again, width);
    click(".qback");
    expect(picked()).toEqual(["Blue"]);
    localStorage.clear();
  });
}

test("a form put back to how it came doesn't fetch the earlier picks again", async () => {
  const qs = [{ question: "Which parts?", multiSelect: true, options: [{ label: "API", recommended: true }, { label: "UI" }] }];
  const earlier = { key: "ckanban.qform.t.a", questions: qs };
  const { render } = await arrows({ storageKey: earlier.key }, qs);
  click(".qopt:nth-child(2)");
  await render({ replied: true });
  act(() => root.unmount());
  const next = { storageKey: "ckanban.qform.t.b", earlier };
  await arrows(next, qs);
  expect(picked()).toEqual(["API", "UI"]);
  click(".qopt:nth-child(2)");
  act(() => root.unmount());
  await arrows(next, qs);
  expect(picked()).toEqual(["API"]);
  localStorage.clear();
});

// Round 45 Y1: "Answer after all" on a form the user skipped.
for (const width of [1280, 390]) {
  test(`a skipped form keeps his picks and words, and Answer after all brings them back (${width}px)`, async () => {
    const storageKey = `ckanban.qform.t.skip${width}`;
    const { render } = await arrows({ storageKey }, questions, width);
    await type("Green");
    const onReopen = mock(() => {});
    await render({ closed: true, skipped: true, onReopen });
    expect(find(".qcard-title").textContent).toBe("Skipped");
    // Also after a reload in between.
    act(() => root.unmount());
    await arrows({ storageKey, closed: true, skipped: true, onReopen }, questions, width);
    const button = find(".qcard button");
    expect(button.textContent).toBe("Answer after all");
    await act(async () => { button.click(); button.click(); });
    expect(onReopen).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    await arrows({ storageKey }, questions, width);
    expect((find("textarea.qother") as unknown as HTMLTextAreaElement).value).toBe("Green");
    // Answered: nothing of it stays behind.
    act(() => root.unmount());
    await arrows({ storageKey, answered: true }, questions, width);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });
}

test("a form that closed another way has no button and forgets the picks, as before", async () => {
  const storageKey = "ckanban.qform.t.task";
  const { render } = await arrows({ storageKey }, questions);
  await type("Green");
  await render({ closed: true });
  expect(find(".qcard").textContent).toBe("Skipped");
  expect(find(".qcard").querySelector("button")).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
});

// The form moves on by itself after a pick on the phone: the main button then sits under a finger that meant the question before.
test("on the phone a tap right after the form moved on by itself skips nothing", async () => {
  await mount(390);
  click(".qopt");
  await settle(300);
  expect(find(".qquestion").textContent).toBe("Where?");
  click(".qmain");
  expect(find(".qquestion").textContent).toBe("Where?");
  await settle(750);
  click(".qmain");
  expect(find(".qquestion").textContent).toBe("Check your answers");
});

test("on the phone the same tap after the last question doesn't send; one after the wait does", async () => {
  const { onSubmit } = await mount(390);
  click(".qopt");
  await settle(300);
  click(".qopt");
  await settle(300);
  expect(find(".qquestion").textContent).toBe("Check your answers");
  click(".qmain");
  await settle();
  expect(onSubmit).not.toHaveBeenCalled();
  await settle(750);
  click(".qmain");
  await settle();
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Blue\n- Where? → Office"]]);
});

test("after the user's own Next or Back there is no wait", async () => {
  await mount(390);
  click(".qopt");
  await settle(300);
  click(".qback");
  click(".qmain");
  click(".qmain");
  expect(find(".qquestion").textContent).toBe("Check your answers");
});

for (const width of [1280, 390]) test(`closing a form of several questions reads "Skip all" at ${width}px, so it isn't the Skip of one question`, async () => {
  await mount(width, 2);
  expect(find(".qclose").textContent).toBe("Skip all");
  await act(async () => root.unmount());
  await mount(width, 1);
  expect(find(".qclose").textContent).toBe("Skip");
});

// Round C8 C: on a computer a pick moves on by itself too.
const three = [...questions, { question: "When?", multiSelect: false, options: [{ label: "Now" }, { label: "Later" }] }];
const threeAnswers = [["My answers:\n- A color? → Red\n- Where? → Home\n- When? → Later"]];
const asks = () => document.querySelector(".qquestion")?.textContent ?? "review";

test("on a computer three pick-one questions take four clicks", async () => {
  const { onSubmit } = await arrows({}, three);
  for (const next of ["Where?", "When?", "review"]) {
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(asks()).toBe(next);
  }
  // Nothing goes out by itself, also after a while.
  await settle(750);
  expect(onSubmit).not.toHaveBeenCalled();
  click(".qmain");
  await settle();
  expect(onSubmit.mock.calls).toEqual(threeAnswers);
});

test("on a computer three pick-one questions take four keys", async () => {
  const { onSubmit } = await arrows({}, three);
  for (const next of ["Where?", "When?", "review"]) {
    await key("2");
    await settle(300);
    expect(asks()).toBe(next);
    expect(at()).toBe("form"); // the next number works at once
  }
  await settle(750);
  expect(onSubmit).not.toHaveBeenCalled();
  await key("Enter");
  await settle();
  expect(onSubmit.mock.calls).toEqual(threeAnswers);
});

for (const ms of [100, 400]) {
  test(`the old habit, a number then Enter ${ms} ms later, moves one question and never sends`, async () => {
    const { onSubmit } = await arrows({}, three);
    for (const next of ["Where?", "When?", "review"]) {
      await key("2");
      await settle(ms);
      await key("Enter");
      await settle(300);
      expect(asks()).toBe(next);
    }
    expect(onSubmit).not.toHaveBeenCalled();
    await settle(750);
    await key("Enter");
    await settle();
    expect(onSubmit.mock.calls).toEqual(threeAnswers);
  });
}

test("on a computer a click on Next, Review or Send right after the move does nothing; one after the wait does", async () => {
  const { onSubmit } = await arrows({}, three);
  for (const next of ["Where?", "When?", "review"]) {
    click(".qopt:nth-child(2)");
    await settle(300);
    click(".qmain");
    await settle();
    expect(asks()).toBe(next);
  }
  expect(onSubmit).not.toHaveBeenCalled();
  await settle(750);
  click(".qmain");
  await settle();
  expect(onSubmit.mock.calls).toEqual(threeAnswers);
});

test("a held number picks one answer and moves one question", async () => {
  const { onSubmit } = await arrows({}, three);
  await key("2");
  await settle(300);
  for (let i = 0; i < 5; i++) {
    await key("2", { repeat: true });
    await settle(60);
  }
  await settle(300);
  expect(asks()).toBe("Where?");
  expect(picked()).toEqual(["Office"]); // filled in beforehand, not picked by the held key
  expect(onSubmit).not.toHaveBeenCalled();
});

test("on a computer a pick-any question and typed words stay put", async () => {
  await arrows({}, [{ ...three[0], multiSelect: true }, three[1], three[2]]);
  expect(find(".qhint").textContent).toBe("1-9 to pick · Enter for next");
  await key("2");
  await settle(300);
  expect(asks()).toBe("A color? · pick any");
  click(".qmain");
  await type("at the back");
  click(".qopt:nth-child(2)");
  await settle(300);
  expect(asks()).toBe("Where?");
  expect(picked()).toEqual(["Home"]);
});

test("on a computer typing right after a pick stops the move", async () => {
  await arrows({}, three);
  await key("2");
  await type("but darker");
  await settle(300);
  expect(asks()).toBe("A color?");
  expect(picked()).toEqual(["Red"]);
});

test("Use this design in the mockup pop-up moves on to the next question", async () => {
  const { onSubmit } = await arrows({ loadMockup: async () => "<p>Mockup</p>" }, [{ ...questions[0], options: [{ label: "Blue", mockup: "a.html" }, { label: "Red", mockup: "b.html" }] }, questions[1]]);
  await act(async () => { document.querySelectorAll<HTMLElement>(".qpreview")[1].click(); });
  await act(async () => { find(".output-use").click(); });
  await settle(300);
  expect(asks()).toBe("Where?");
  expect(at()).toBe("form");
  click(".qback");
  expect(picked()).toEqual(["Red"]);
  expect(onSubmit).not.toHaveBeenCalled();
});

test("Back, then another pick, moves on again", async () => {
  await arrows({}, three);
  await key("1");
  await settle(300);
  await key("Backspace");
  expect(asks()).toBe("A color?");
  await key("2");
  await settle(300);
  expect(asks()).toBe("Where?");
  click(".qback");
  expect(picked()).toEqual(["Red"]);
});

// Round C9 C: a note beside a pick, and Change on Review.
const boxSays = () => find("textarea.qother").getAttribute("placeholder");
const four = [...three, { question: "How big?", multiSelect: false, options: [{ label: "Small" }, { label: "Large" }] }];
/** Picks the first option of every question, up to Review (a pick-any one goes on with the main button). */
async function toReview(qs: { multiSelect: boolean }[]) {
  for (const q of qs) {
    click(".qopt");
    if (q.multiSelect) click(".qmain");
    await settle(300);
  }
  await settle(750);
}
const given = () => [...document.querySelectorAll(".qcheck-a, .qsummary li > span")].map((e) => e.textContent);

for (const width of [1280, 390]) {
  const change = width === 390 ? ".qcheck-change" : ".qsummary button";
  const review = width === 390 ? "Check your answers" : "review";

  test(`once an answer is picked the empty box asks for a note, which goes out beside it (${width}px)`, async () => {
    const { onSubmit } = await arrows({}, questions, width);
    expect(boxSays()).toBe("Or type your own");
    click(".qopt");
    await settle(300);
    expect(boxSays()).toBe("Or type your own"); // the next question has no pick yet
    click(".qback");
    expect(boxSays()).toBe("Add a note to your pick");
    expect(find("textarea.qother").getAttribute("aria-label")).toBe("Your own answer");
    await type("but darker");
    click(".qmain");
    click(".qopt");
    await settle(1050);
    click(".qmain");
    await settle();
    expect(onSubmit.mock.calls).toEqual([["My answers:\n- A color? → Blue; but darker\n- Where? → Office"]]);
  });

  test(`Change on Review comes back to Review after the new pick, and sends nothing (${width}px)`, async () => {
    const { onSubmit } = await arrows({}, four, width);
    await toReview(four);
    expect(asks()).toBe(review);
    click(change);
    expect(asks()).toBe("A color?");
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(asks()).toBe(review);
    expect(given()).toEqual(["Red", "Office", "Now", "Small"]);
    // A quick press meant for the question does nothing here.
    click(".qmain");
    await key("Enter");
    await settle();
    expect(onSubmit).not.toHaveBeenCalled();
    await settle(750);
    click(".qmain");
    await settle();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test(`Change, words and Next come back to Review, where a double press sends nothing (${width}px)`, async () => {
    const { onSubmit } = await arrows({}, four, width);
    await toReview(four);
    click(change);
    await type("but darker");
    click(".qmain");
    expect(asks()).toBe(review);
    expect(given()[0]).toBe("Blue; but darker");
    click(".qmain");
    await settle();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test(`a pick-any question opened by Change waits for Next (${width}px)`, async () => {
    const qs = [{ ...questions[0]!, multiSelect: true }, ...four.slice(1)];
    await arrows({}, qs, width);
    await toReview(qs);
    click(change);
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(asks()).toContain("A color?");
    click(".qmain");
    expect(asks()).toBe(review);
    expect(given()[0]).toBe("Blue; Red");
  });

  test(`Back ends the way to Review (${width}px)`, async () => {
    await arrows({}, four, width);
    await toReview(four);
    const second = width === 390 ? ".qcheck li:nth-child(2) .qcheck-change" : ".qsummary li:nth-child(2) button";
    click(second);
    expect(asks()).toBe("Where?");
    click(".qback");
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(asks()).toBe("Where?");
    await settle(750);
    click(".qmain");
    expect(asks()).toBe("When?");
  });

  test(`a reload ends the way to Review (${width}px)`, async () => {
    const storageKey = `ckanban.qform.review.${width}`;
    await arrows({ storageKey }, four, width);
    await toReview(four);
    click(change);
    act(() => root.unmount());
    await arrows({ storageKey }, four, width);
    expect(asks()).toBe("A color?");
    click(".qopt:nth-child(2)");
    await settle(300);
    expect(asks()).toBe("Where?");
    localStorage.clear();
  });
}

test("a dot ends the way to Review", async () => {
  await arrows({}, four);
  await toReview(four);
  click(".qsummary button");
  click(".qstep:nth-child(2)");
  click(".qopt");
  await settle(300);
  expect(asks()).toBe("When?");
});

test("the button names Review when it leads there", async () => {
  await arrows({}, four);
  await toReview(four);
  click(".qsummary button");
  expect(find(".qmain").textContent).toBe("Review →");
  click(".qstep:nth-child(1)");
  expect(find(".qmain").textContent).toBe("Next →");
});
