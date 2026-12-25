/**
 * The part of the comments that runs inside the sealed frame: it lets the user pick a part of the page, draws the numbers
 * and finds each part again when the page changes. It only talks to the board by messages (mockParts.ts).
 */
import { CK, KINDS, MAX_KEY, MAX_SELECTOR, MAX_WORDS, type MockPart, type PartRect, type ToFrame } from "./mockParts";

interface Args { ck: typeof CK; kinds: Record<string, string>; words: number; selector: number; key: number }

/**
 * Goes into the page as text (`toString`), so it may use nothing from outside but its argument and the browser.
 * It is the page's first script: its listeners come before the page's own, and so can keep a tap from using the page.
 */
export function commentsInFrame(C: Args) {
  type Shown = NonNullable<ToFrame["list"]>[number];
  const doc = document, root = doc.documentElement;
  let on = false;
  let list: Shown[] = [];
  let at: string | null = null;
  let picked: Element | null = null;
  let hover: Element | null = null;
  /** The part the keyboard is on. */
  let cursor: Element | null = null;
  /** Each comment's part, once found. */
  const found = new Map<string, Element>();
  const pins = new Map<string, HTMLButtonElement>();
  /** The missing ones the board was told of (null: nothing yet on this page). */
  let told: string | null = null;
  let stale = true;
  /** What had the keyboard here when the editor opened. */
  let back: HTMLElement | null = null;

  doc.currentScript?.remove();
  const tell = (m: object) => parent.postMessage({ ck: C.ck, ...m }, "*");

  // ---- What a part is called, and how it is found again

  const isText = (n: Node | null): n is Text => !!n && !n.parentElement?.closest("script,style,template,noscript");
  /** All text in it, hidden or not: the same after a reload, whatever is shown. "|" parts the key. */
  const textOf = (el: Element, max: number) => {
    let out = "";
    const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && out.length < max; n = walk.nextNode()) if (isText(n)) out += n.data.replace(/\s+/g, "").replace(/\|/g, "/");
    return out.slice(0, max);
  };
  /** Tag and text, then the text around it: that tells the "Edit" of one row from the next row's. */
  const ownKey = (el: Element) => {
    const text = textOf(el, C.key / 2)
      || ["alt", "placeholder", "aria-label", "title", "name", "src"].map((a) => (el.getAttribute(a) ?? "").slice(-30).replace(/[\s|]+/g, "")).join("").slice(0, C.key / 2);
    return `${el.localName}|${text}`;
  };
  const keyOf = (el: Element) => `${ownKey(el)}|${el.parentElement && el !== doc.body ? textOf(el.parentElement, C.key / 4) : ""}`.slice(0, C.key);
  /** The words a person sees in it. */
  const wordsOf = (el: Element) => {
    if (el === doc.body) return "";
    const block = (e: Element | null) => {
      while (e && e !== el && getComputedStyle(e).display === "inline") e = e.parentElement;
      return e;
    };
    let out = "";
    let last: Element | null = null;
    const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walk.nextNode(); n && out.length < C.words * 2; n = walk.nextNode()) {
      if (n.nodeType === 1) {
        if ((n as Element).localName === "br") out += " ";
        continue;
      }
      const p = n.parentElement!;
      if (!isText(n) || !n.data.trim() && !out || !p.getClientRects().length) continue;
      const mine = block(p);
      if (last && mine !== last) out += " ";
      last = mine;
      out += n.data;
    }
    const attr = (a: string) => el.getAttribute(a) ?? "";
    const typed = el instanceof HTMLInputElement && /^(submit|button|reset)$/.test(el.type) ? el.value : "";
    return (out.replace(/\s+/g, " ").trim() || typed || attr("aria-label") || attr("alt") || attr("placeholder") || attr("title")).slice(0, C.words).trim();
  };
  const kindOf = (el: Element) => {
    const role = el.getAttribute("role") ?? "";
    if (Object.hasOwn(C.kinds, role)) return C.kinds[role];
    if (el instanceof HTMLInputElement) return C.kinds[/^(submit|button|reset|image)$/.test(el.type) ? "button" : /^(checkbox|radio|range)$/.test(el.type) ? el.type : "input"];
    if (Object.hasOwn(C.kinds, el.localName)) return C.kinds[el.localName];
    return !el.childElementCount && el.textContent?.trim() ? C.kinds.text : C.kinds.box;
  };
  /** The shortest path that names only this element, "" when there is none short enough. */
  const pathOf = (el: Element) => {
    const only = (s: string) => {
      const all = doc.querySelectorAll(s);
      return all.length === 1 && all[0] === el;
    };
    let path = "";
    for (let e: Element | null = el; e && e !== root && path.length <= C.selector; e = e.parentElement) {
      let step = "";
      if (e.id && doc.querySelectorAll(`#${CSS.escape(e.id)}`).length === 1) step = `#${CSS.escape(e.id)}`;
      else {
        step = CSS.escape(e.localName) + [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
        const siblings = [...(e.parentElement?.children ?? [])];
        if (siblings.filter((s) => s.matches(step)).length > 1) step += `:nth-of-type(${siblings.filter((s) => s.localName === e!.localName).indexOf(e) + 1})`;
      }
      path = path ? `${step} > ${path}` : step;
      if (only(path)) return path.length <= C.selector ? path : "";
    }
    return "";
  };
  /** The part a tap on `el` means: a whole button, not the word in it; a whole drawing, not one line of it. */
  const partOf = (el: Element | null): Element | null => {
    if (!el || el === host) return null;
    if (el === root) return doc.body;
    for (let svg = el.closest("svg"); svg; svg = svg.parentElement?.closest("svg") ?? null) el = svg;
    return el.closest("button,a,summary,select,[role=button],[role=tab],[role=link],[role=switch]") ?? el;
  };
  const find = (c: Shown): Element | null => {
    const seen = found.get(c.id);
    if (seen?.isConnected) return seen;
    const own = c.key.slice(0, c.key.lastIndexOf("|")), [tag, text] = own.split("|");
    let el: Element | null = null;
    try { el = c.selector ? doc.querySelector(c.selector) : null; } catch {}
    if (el && keyOf(el) === c.key) return el;
    // Perhaps it moved: the only one with the same words, or the only one of those with the same words around it.
    const like = text ? sameAs(tag, own) : [];
    const around = like.filter((e) => keyOf(e) === c.key);
    if (around.length === 1) return around[0];
    if (el && ownKey(el) === own) return el;
    if (like.length === 1) return like[0];
    // An id names it even with other words in it.
    return el && el.localName === tag && !!el.id && c.selector.endsWith(`#${CSS.escape(el.id)}`) ? el : null;
  };
  /** The elements with these words. A page with more of the tag than this isn't searched to its end. */
  const sameAs = (tag: string, own: string) => {
    const out: Element[] = [];
    const all = doc.getElementsByTagName(tag);
    for (let i = 0; i < Math.min(all.length, 3000); i++) if (ownKey(all[i]) === own) out.push(all[i]);
    return out;
  };
  /** For one of several that say the same: the words around it, from the first box that says more. */
  const nearOf = (el: Element, words: string) => {
    if (el === doc.body || sameAs(el.localName, ownKey(el)).length < 2) return "";
    for (let e = el.parentElement; e && e !== doc.body; e = e.parentElement) {
      const more = wordsOf(e);
      if (more && more !== words) return more;
    }
    return "";
  };

  // ---- Where things stand. The board's fit script may zoom the page out; the numbers keep their size.

  let zoom = 1, scale = 1;
  const measure = () => {
    const z = Number(root.style.zoom) || 1;
    if (z === zoom) return;
    zoom = z;
    host.style.zoom = String(1 / z);
    // Older browsers give a zoomed element's place in its own pixels, newer ones in the window's.
    const probe = doc.createElement("ck-probe");
    probe.style.cssText = "position:absolute;width:100px;height:0;display:block";
    root.append(probe);
    scale = z !== 1 && Math.abs(probe.getBoundingClientRect().width - 100) < 1 ? z : 1;
    probe.remove();
  };
  const rectOf = (el: Element): PartRect => {
    const r = el.getBoundingClientRect();
    return { x: r.left * scale, y: r.top * scale, w: r.width * scale, h: r.height * scale };
  };
  /** Shown, and not scrolled out of a box that cuts it off. */
  const visible = (el: Element, r: PartRect) => {
    if (!r.w || !r.h || getComputedStyle(el).visibility === "hidden") return false;
    for (let e = el.parentElement; e && e !== doc.body && e !== root; e = e.parentElement) {
      if (getComputedStyle(e).overflow === "visible") continue;
      const b = rectOf(e);
      if (r.y + r.h <= b.y || r.y >= b.y + b.h || r.x + r.w <= b.x || r.x >= b.x + b.w) return false;
    }
    return true;
  };

  /** Nothing stands before it on its line. */
  const starts = (el: Element, r: PartRect) => {
    let box = el.parentElement;
    while (box && getComputedStyle(box).display === "inline") box = box.parentElement;
    if (!box || el === doc.body) return true;
    const css = getComputedStyle(box);
    return r.x - rectOf(box).x - (parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth)) * scale < 4;
  };

  // ---- What is drawn: in a shadow root, so the page's styles and the numbers don't touch each other

  const host = doc.createElement("ck-comments");
  host.style.cssText = "all:initial;position:absolute;left:0;top:0;width:0;height:0;display:block;z-index:2147483647";
  const shade = host.attachShadow({ mode: "open" });
  shade.innerHTML = `<style>
    .pin{position:absolute;width:28px;height:28px;box-sizing:border-box;border-radius:50%;border:2px solid var(--on-pin);background:var(--pin);color:var(--on-pin);
      font:700 13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:0;margin:0;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
    .pin::after{content:"";position:absolute;inset:-10px;border-radius:50%}
    .pin:active{opacity:.75}
    .pin:focus{outline:none}
    .pin:focus-visible{outline:3px solid var(--pick);outline-offset:2px}
    .mark{position:absolute;box-sizing:border-box;border-radius:4px;pointer-events:none}
    .hover{border:2px dashed var(--pick)}
    .cursor{border:3px solid var(--pick)}
    .sel{border:2px solid var(--pin)}
    .keys{position:absolute;width:1px;height:1px;outline:none}
    [hidden]{display:none}
  </style><div class="mark hover" hidden></div><div class="mark cursor" hidden></div><div class="mark sel" hidden></div>
  <div class="keys" role="application" tabindex="0" hidden aria-label="Parts of the page. Up and down arrows go through them, left arrow takes the box around one, Enter comments on it."></div>`;
  const marks = (["hover", "cursor", "sel"] as const).map((c) => shade.querySelector<HTMLElement>(`.${c}`)!);
  const keys = shade.querySelector<HTMLElement>(".keys")!;

  const outline = (box: HTMLElement, el: Element | null, h: DOMRect) => {
    const r = el?.isConnected ? rectOf(el) : null;
    const show = !!el && !!r && visible(el, r);
    box.hidden = !show;
    if (show) Object.assign(box.style, { left: `${r!.x - h.left - 3}px`, top: `${r!.y - h.top - 3}px`, width: `${r!.w + 6}px`, height: `${r!.h + 6}px` });
  };

  const draw = () => {
    if (!doc.body) return;
    if (!host.isConnected) root.insertBefore(host, doc.body);
    measure();
    const h = host.getBoundingClientRect();
    const editing = at === "new" ? picked : at ? found.get(at) ?? null : null;
    outline(marks[0], on && hover !== editing ? hover : null, h);
    outline(marks[1], on && shade.activeElement === keys ? cursor : null, h);
    outline(marks[2], editing, h);
    keys.hidden = !on;
    const taken: { x: number; y: number }[] = [];
    for (const c of list) {
      let pin = pins.get(c.id);
      if (!pin) {
        pin = doc.createElement("button");
        pin.type = "button";
        pin.className = "pin";
        pin.dataset.id = c.id;
        shade.append(pin);
        pins.set(c.id, pin);
      }
      if (pin.textContent !== String(c.n)) {
        pin.textContent = String(c.n);
        pin.setAttribute("aria-label", `Comment ${c.n}`);
      }
      const el = found.get(c.id);
      const r = el?.isConnected ? rectOf(el) : null;
      pin.hidden = !r || !visible(el!, r);
      if (!r || pin.hidden) continue;
      // Left of the part, at its middle, where a line starts and there is room; else at its top left corner, so it
      // doesn't hide what stands before the part. Never over another number.
      const room = r.x >= 34 && starts(el!, r);
      const top = room ? (r.h <= 120 ? r.y + r.h / 2 - 14 : r.y) : r.y - 20;
      const y = Math.max(0, top + scrollY) - scrollY - h.top;
      let x = Math.max(2, room ? r.x - 32 : r.x - 20) - h.left;
      while (taken.some((t) => Math.abs(t.x - x) < 28 && Math.abs(t.y - y) < 28)) x += 30;
      taken.push({ x, y });
      pin.style.left = `${x}px`;
      pin.style.top = `${y}px`;
    }
    for (const [id, pin] of pins) {
      if (list.some((c) => c.id === id)) continue;
      pin.remove();
      pins.delete(id);
      found.delete(id);
    }
  };
  /** Look for the parts, and tell the board which are gone or stand elsewhere. */
  const settle = () => {
    stale = false;
    const missing: string[] = [];
    const moved: { id: string; selector: string }[] = [];
    for (const c of list) {
      const el = find(c);
      if (!el) {
        found.delete(c.id);
        missing.push(c.id);
        continue;
      }
      if (found.get(c.id) !== el) {
        found.set(c.id, el);
        let same = false;
        try { same = !!c.selector && doc.querySelector(c.selector) === el; } catch {}
        const selector = same ? "" : pathOf(el);
        if (selector) moved.push({ id: c.id, selector });
      }
    }
    const news = missing.join();
    if (news !== told || moved.length) tell({ type: "parts", missing, moved });
    told = news;
  };
  let frame = 0;
  const later = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };

  // ---- Picking

  const pick = (from: Element | null) => {
    const el = partOf(from);
    if (!el) return;
    const mine = list.find((c) => found.get(c.id) === el);
    if (mine) return open(mine.id);
    picked = el;
    back = shade.activeElement as HTMLElement | null;
    const words = wordsOf(el);
    const part: MockPart = { kind: kindOf(el), words, near: nearOf(el, words), selector: pathOf(el), key: keyOf(el) };
    tell({ type: "pick", part, rect: rectOf(el) });
  };
  const open = (id: string) => {
    const el = found.get(id);
    if (!el) return;
    const r = rectOf(el);
    if (r.y < 0 || r.y + Math.min(r.h, innerHeight) > innerHeight) el.scrollIntoView({ block: "center" });
    back = shade.activeElement as HTMLElement | null;
    tell({ type: "open", id, rect: rectOf(el) });
  };
  /** The parts in reading order: what has words of its own, can be used, or is a picture. */
  const stops = () => {
    const all = doc.body.getElementsByTagName("*");
    const out: Element[] = [];
    // Pages beyond this many elements: the keyboard reaches the first ones, a tap reaches all.
    for (let i = 0; i < Math.min(all.length, 5000); i++) {
      const el = all[i];
      if (partOf(el) !== el || el.matches("script,style,template,noscript,option")) continue;
      const own = [...el.childNodes].some((n) => n.nodeType === 3 && !!(n as Text).data.trim());
      if ((own || el.matches("button,a,input,select,textarea,img,svg,canvas,video")) && visible(el, rectOf(el))) out.push(el);
    }
    return out;
  };
  const onKeys = (e: KeyboardEvent) => {
    if (e.key === "Tab") return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!e.repeat) pick(cursor);
      return;
    }
    const all = stops();
    const here = cursor;
    if (e.key === "ArrowLeft") cursor = here && here !== doc.body ? here.parentElement : here;
    else if (e.key === "ArrowDown" || e.key === "ArrowRight") cursor = (here && all.find((el) => here !== el && !!(here.compareDocumentPosition(el) & 4))) || here || all[0] || null;
    else if (e.key === "ArrowUp") cursor = (here && all.findLast((el) => here !== el && !!(here.compareDocumentPosition(el) & 2))) || here || null;
    else return;
    e.preventDefault();
    cursor?.scrollIntoView({ block: "nearest" });
    draw();
  };
  keys.addEventListener("focus", () => {
    if (!cursor?.isConnected) cursor = stops()[0] ?? null;
    draw();
  });
  keys.addEventListener("blur", later);

  const inside = (e: Event) => (e.target === host ? (e.composedPath()[0] as HTMLElement) : null);
  let down: { x: number; y: number; at: number } | null = null;
  let tap: ReturnType<typeof setTimeout> | undefined;
  /** When a tap was taken without its click: a click that still comes is the same tap. */
  let tapped = 0;
  window.addEventListener("click", (e) => {
    const pin = inside(e)?.closest<HTMLElement>(".pin");
    if (!pin && !on) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    clearTimeout(tap);
    if (pin) open(pin.dataset.id!);
    else if (!inside(e) && Date.now() - tapped > 500) pick(e.target as Element);
  }, true);
  // An iPhone only sends clicks for parts that something listens to.
  root.addEventListener("click", () => {});
  // The rest of a press: kept from the page while picking. Scrolling with a finger still works.
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "dblclick", "submit", "dragstart", "keyup", "keypress"]) {
    window.addEventListener(type, (e) => {
      if (!on && !inside(e) && !(at !== null && type.startsWith("key"))) return;
      e.stopImmediatePropagation();
      if (type === "mousedown" && !inside(e) || type === "submit" || type === "dragstart") e.preventDefault();
      const p = e as PointerEvent;
      if (type === "pointerdown") {
        down = { x: p.clientX, y: p.clientY, at: Date.now() };
        tapped = 0; // a new press: its click is its own
      }
      if (type === "pointerup" && on && !inside(e) && down && Math.hypot(p.clientX - down.x, p.clientY - down.y) < 10) {
        // A switched-off button gets no click, and on some phones nor does a part that isn't a button.
        const el = doc.elementFromPoint(p.clientX, p.clientY), off = el?.closest(":disabled");
        clearTimeout(tap);
        if (off || (p.pointerType === "touch" && Date.now() - down.at < 500)) {
          tap = setTimeout(() => {
            tapped = Date.now();
            pick(off ?? el);
          }, off ? 60 : 300);
        }
      }
    }, { capture: true, passive: type.startsWith("touch") });
  }
  window.addEventListener("pointermove", (e) => {
    const next = on && e.pointerType === "mouse" && !inside(e) ? partOf(e.target as Element) : null;
    if (next === hover) return;
    hover = next;
    later();
  }, true);
  root.addEventListener("pointerleave", () => { hover = null; later(); });
  window.addEventListener("keydown", (e) => {
    const mine = inside(e);
    // While a comment is being written no key is for the page, should it have taken the keyboard.
    if (!on && !mine && at === null) return;
    if (on && e.key === "Escape" && !e.isComposing) {
      e.stopImmediatePropagation();
      return tell({ type: "done" });
    }
    if (e.key === "Escape") return; // the pop-up's own script closes it
    e.stopImmediatePropagation();
    if (mine === keys) return onKeys(e);
    if (mine || e.key === "Tab" || !(e.target as Element).matches?.("input,textarea,select,[contenteditable]")) return;
    e.preventDefault(); // no typing into the page
    if (on && e.key === "Enter" && !e.repeat) pick(e.target as Element);
  }, true);

  // ---- The board

  const cross = (() => {
    try {
      const sheet = new CSSStyleSheet();
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      return sheet;
    } catch { return null; } // only the pointer's shape
  })();
  window.addEventListener("message", (e) => {
    const m = e.data as ToFrame | null;
    if (e.source !== parent || !m || m.ck !== C.ck) return;
    e.stopImmediatePropagation();
    if (m.type === "open") return open(m.id!);
    const was = on, wasAt = at;
    on = !!m.on;
    list = m.list ?? [];
    at = m.at ?? null;
    if (m.look) for (const [k, v] of Object.entries({ "--pin": m.look.pin, "--on-pin": m.look.onPin, "--pick": m.look.pick })) host.style.setProperty(k, v);
    if (!on) hover = null;
    if (on !== was) cross?.replaceSync(on ? "*{cursor:crosshair!important}" : "");
    // The part just picked is this comment's, also when others look the same.
    const fresh = at === null && picked ? list.filter((c) => !found.has(c.id) && c.key === keyOf(picked!)) : [];
    if (fresh.length === 1) found.set(fresh[0].id, picked!);
    if (at !== "new") picked = null;
    settle();
    draw();
    // The editor closed: the board gave the frame the keyboard back, and it goes on from the same place.
    if (wasAt !== null && at === null && back) {
      (back.isConnected ? back : keys).focus({ preventScroll: true });
      back = null;
    }
  });
  const start = () => {
    draw();
    new MutationObserver(() => { stale = true; later(); }).observe(doc.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener("scroll", later, { capture: true, passive: true });
    window.addEventListener("resize", later);
    // Tabs, folds and animations move parts without a word: look a few times a second, only while there is something to place.
    setInterval(() => {
      if (doc.hidden || (!list.length && !on)) return;
      if (stale) settle();
      draw();
    }, 300);
    tell({ type: "ready" });
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start);
  else start();
}

/** A page that can be commented on. The script goes right after the doctype: before it, the page would lay out as an old one. */
export function withComments(html: string): string {
  const args: Args = { ck: CK, kinds: KINDS, words: MAX_WORDS, selector: MAX_SELECTOR, key: MAX_KEY };
  const script = `<script>(${commentsInFrame.toString()})(${JSON.stringify(args)})</script>`;
  const head = /^(?:\s|<!--(?:(?!-->)[\s\S])*-->)*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
  return head + script + html.slice(head.length);
}
