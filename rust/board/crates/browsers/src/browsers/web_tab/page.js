// Runs in a page of the user's browser (web_tab.rs), in a world of its own: the page can neither see nor change it.
// An expression that gives the tools; the board keeps them in that world as `ck` and calls one at a time. Everything it
// gives back carries the page's words, so the board and the window treat it as untrusted.
(() => {
  const C = { words: 120, selector: 300, key: 200, value: 20000, options: 500, kinds: {
    button: "button", a: "link", link: "link", tab: "tab", switch: "switch", checkbox: "checkbox", radio: "option", range: "slider",
    h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", heading: "heading",
    p: "text", span: "text", b: "text", strong: "text", em: "text", i: "text", small: "text", text: "text",
    img: "picture", picture: "picture", svg: "drawing", canvas: "drawing", video: "video",
    input: "field", textarea: "field", textbox: "field", select: "list to pick from", combobox: "list to pick from", label: "label",
    ul: "list", ol: "list", li: "list item", listitem: "list item", table: "table", tr: "table row", row: "table row", td: "table cell", th: "table cell",
    nav: "menu", header: "header", footer: "footer", form: "form", dialog: "dialog", body: "whole page", box: "box",
  } };
  /** Each comment's part, once found. */
  const found = new Map();
  /** Fields that were a password field once: "show password" turns them into plain ones. */
  const secrets = new WeakSet();
  const ck = {
    /** The frame of another site the last call ended in: the board goes on in there. */
    frame: null,
  };

  // ---- Copied from commentsInFrame (web/src/features/files/mockFrame.ts), without its types: a comment on a page names a
  // part with the same words as one on a mockup. test/web-tab-parts.test.ts checks that both say the same.
  const parts = () => {
    const doc = document, root = doc.documentElement, host = null;
    const isText = (n) => !!n && !n.parentElement?.closest("script,style,template,noscript");
    /** All text in it, hidden or not: the same after a reload, whatever is shown. "|" parts the key. */
    const textOf = (el, max) => {
      let out = "";
      const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n && out.length < max; n = walk.nextNode()) if (isText(n)) out += n.data.replace(/\s+/g, "").replace(/\|/g, "/");
      return out.slice(0, max);
    };
    /** Tag and text, then the text around it: that tells the "Edit" of one row from the next row's. */
    const ownKey = (el) => {
      const text = textOf(el, C.key / 2)
        || ["alt", "placeholder", "aria-label", "title", "name", "src"].map((a) => (el.getAttribute(a) ?? "").slice(-30).replace(/[\s|]+/g, "")).join("").slice(0, C.key / 2);
      return `${el.localName}|${text}`;
    };
    const keyOf = (el) => `${ownKey(el)}|${el.parentElement && el !== doc.body ? textOf(el.parentElement, C.key / 4) : ""}`.slice(0, C.key);
    /** The words a person sees in it. */
    const wordsOf = (el) => {
      if (el === doc.body) return "";
      const block = (e) => {
        while (e && e !== el && getComputedStyle(e).display === "inline") e = e.parentElement;
        return e;
      };
      let out = "";
      let last = null;
      const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let n = walk.nextNode(); n && out.length < C.words * 2; n = walk.nextNode()) {
        if (n.nodeType === 1) {
          if (n.localName === "br") out += " ";
          continue;
        }
        const p = n.parentElement;
        if (!isText(n) || !n.data.trim() && !out || !p.getClientRects().length) continue;
        const mine = block(p);
        if (last && mine !== last) out += " ";
        last = mine;
        out += n.data;
      }
      const attr = (a) => el.getAttribute(a) ?? "";
      const typed = el instanceof HTMLInputElement && /^(submit|button|reset)$/.test(el.type) ? el.value : "";
      return (out.replace(/\s+/g, " ").trim() || typed || attr("aria-label") || attr("alt") || attr("placeholder") || attr("title")).slice(0, C.words).trim();
    };
    const kindOf = (el) => {
      const role = el.getAttribute("role") ?? "";
      if (Object.hasOwn(C.kinds, role)) return C.kinds[role];
      if (el instanceof HTMLInputElement) return C.kinds[/^(submit|button|reset|image)$/.test(el.type) ? "button" : /^(checkbox|radio|range)$/.test(el.type) ? el.type : "input"];
      if (Object.hasOwn(C.kinds, el.localName)) return C.kinds[el.localName];
      return !el.childElementCount && el.textContent?.trim() ? C.kinds.text : C.kinds.box;
    };
    /** The shortest path that names only this element, "" when there is none short enough. */
    const pathOf = (el) => {
      const only = (s) => {
        const all = doc.querySelectorAll(s);
        return all.length === 1 && all[0] === el;
      };
      let path = "";
      for (let e = el; e && e !== root && path.length <= C.selector; e = e.parentElement) {
        let step = "";
        if (e.id && doc.querySelectorAll(`#${CSS.escape(e.id)}`).length === 1) step = `#${CSS.escape(e.id)}`;
        else {
          step = CSS.escape(e.localName) + [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
          const siblings = [...(e.parentElement?.children ?? [])];
          if (siblings.filter((s) => s.matches(step)).length > 1) step += `:nth-of-type(${siblings.filter((s) => s.localName === e.localName).indexOf(e) + 1})`;
        }
        path = path ? `${step} > ${path}` : step;
        if (only(path)) return path.length <= C.selector ? path : "";
      }
      return "";
    };
    /** The part a tap on `el` means: a whole button, not the word in it; a whole drawing, not one line of it. */
    const partOf = (el) => {
      if (!el || el === host) return null;
      if (el === root) return doc.body;
      for (let svg = el.closest("svg"); svg; svg = svg.parentElement?.closest("svg") ?? null) el = svg;
      return el.closest("button,a,summary,select,[role=button],[role=tab],[role=link],[role=switch]") ?? el;
    };
    const find = (c) => {
      const seen = found.get(c.id);
      if (seen?.isConnected) return seen;
      const own = c.key.slice(0, c.key.lastIndexOf("|")), [tag, text] = own.split("|");
      let el = null;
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
    const sameAs = (tag, own) => {
      const out = [];
      const all = doc.getElementsByTagName(tag);
      for (let i = 0; i < Math.min(all.length, 3000); i++) if (ownKey(all[i]) === own) out.push(all[i]);
      return out;
    };
    /** For one of several that say the same: the words around it, from the first box that says more. */
    const nearOf = (el, words) => {
      if (el === doc.body || sameAs(el.localName, ownKey(el)).length < 2) return "";
      for (let e = el.parentElement; e && e !== doc.body; e = e.parentElement) {
        const more = wordsOf(e);
        if (more && more !== words) return more;
      }
      return "";
    };
    /** Shown, and not scrolled out of a box that cuts it off. */
    const visible = (el, r) => {
      if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") return false;
      for (let e = el.parentElement; e && e !== doc.body && e !== root; e = e.parentElement) {
        if (getComputedStyle(e).overflow === "visible") continue;
        const b = e.getBoundingClientRect();
        if (r.bottom <= b.top || r.top >= b.bottom || r.right <= b.left || r.left >= b.right) return false;
      }
      return true;
    };
    return { partOf, kindOf, wordsOf, nearOf, pathOf, keyOf, find, visible };
  };
  // ---- End of the copy

  const view = () => {
    const v = visualViewport;
    return { x: v.offsetLeft, y: v.offsetTop, w: v.width || innerWidth || 1, h: v.height || innerHeight || 1 };
  };
  /** In shares of the picture. */
  const share = (r) => {
    const v = view();
    return { x: (r.left - v.x) / v.w, y: (r.top - v.y) / v.h, w: r.width / v.w, h: r.height / v.h };
  };
  const rectOf = (el) => share(el.getBoundingClientRect());

  /** Which part of the page is there (shares of the picture). */
  ck.pick = (x, y) => {
    const v = view(), p = parts();
    const el = p.partOf(document.elementFromPoint(v.x + x * v.w, v.y + y * v.h));
    if (!el) return { part: null, rect: null };
    const words = p.wordsOf(el);
    return { part: { kind: p.kindOf(el), words, near: p.nearOf(el, words), selector: p.pathOf(el), key: p.keyOf(el) }, rect: rectOf(el) };
  };

  /** Where these parts are now. One that is on the page but not shown is neither found nor missing. */
  ck.find = (list) => {
    const p = parts();
    const out = { found: [], missing: [], moved: [] };
    for (const c of list) {
      const el = p.find(c);
      if (!el) {
        found.delete(c.id);
        out.missing.push(c.id);
        continue;
      }
      if (found.get(c.id) !== el) {
        found.set(c.id, el);
        let same = false;
        try { same = !!c.selector && document.querySelector(c.selector) === el; } catch {}
        const selector = same ? "" : p.pathOf(el);
        if (selector) out.moved.push({ id: c.id, selector });
      }
      if (p.visible(el, el.getBoundingClientRect())) out.found.push({ id: c.id, rect: rectOf(el) });
    }
    return out;
  };

  /** What is at a point of this frame, inside open shadow roots and frames of the same site. */
  const deepest = (doc, x, y) => {
    let el = doc.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el?.localName !== "iframe" && el?.localName !== "frame") return { el, x, y };
    const r = el.getBoundingClientRect();
    const px = x - r.left - el.clientLeft, py = y - r.top - el.clientTop;
    let inside = null;
    try { inside = el.contentDocument; } catch {}
    return inside ? deepest(inside, px, py) : { el, x: px, y: py, frame: true };
  };
  /** A field whose own list, calendar or colours Chrome shows in a window of its own, which isn't in the picture. */
  const opensWindow = (el) => !el.disabled && (
    (el.localName === "select" && !el.multiple && el.size <= 1)
    || (el.localName === "input" && !el.readOnly && /^(color|date|datetime-local|month|week|time)$/.test(el.type)));

  /**
   * Before a tap: a field that opens a window of Chrome's own only gets the cursor (`taken`), everything else gets the real
   * tap. `css`: x and y are this frame's own pixels, else shares of the picture. `menu`: a right click, given to the page
   * as an event, so no menu of Chrome's opens on the Mac.
   */
  ck.press = (x, y, css, menu) => {
    // The tap may be on "show password".
    findSecrets();
    const v = view();
    ck.frame = null;
    const at = css ? deepest(document, x, y) : deepest(document, v.x + x * v.w, v.y + y * v.h);
    if (at.frame) {
      ck.frame = at.el;
      return { frame: true, x: at.x, y: at.y, w: v.w, h: v.h };
    }
    if (menu) {
      at.el?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2, buttons: 2, clientX: at.x, clientY: at.y }));
      return { taken: true, w: v.w, h: v.h };
    }
    const el = at.el?.closest?.("select,input");
    // "Forgot password" and the like: not a login being sent.
    const link = !!at.el?.closest?.("a[href]")?.getAttribute("href").match(/^(?!#|javascript:)./i);
    if (!el || !opensWindow(el)) return { taken: false, w: v.w, h: v.h, link };
    el.focus({ preventScroll: true });
    return { taken: true, w: v.w, h: v.h };
  };

  const focused = () => {
    let el = document.activeElement;
    for (;;) {
      if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      else if (el?.localName === "iframe" || el?.localName === "frame") {
        let inside = null;
        try { inside = el.contentDocument; } catch {}
        if (!inside) return { el, frame: true };
        el = inside.activeElement;
      } else return { el };
    }
  };
  const line = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  /** A password field, or any other one that shows dots; also when it did before. */
  const isSecret = (el) => {
    const input = el.localName === "input" && (el.type === "password" || /\b(current|new)-password\b/.test(el.autocomplete));
    if (input || !/^(|none)$/.test(getComputedStyle(el).webkitTextSecurity ?? "")) keep(el);
    return secrets.has(el);
  };
  /** The same ones, to go through; also those a page took out. */
  let kept = [];
  const keep = (el) => {
    if (secrets.has(el)) return;
    secrets.add(el);
    kept.push(new WeakRef(el));
  };
  /** A plain field that shows what a password field holds: "show password" by another field in its place. */
  const isTwin = (el) => {
    if (secrets.has(el) || !el.value) return false;
    kept = kept.filter((r) => r.deref());
    const twin = kept.map((r) => r.deref()).find((e) => e && e !== el && e.value === el.value);
    // The password field itself is out of sight: this one stands for it from now on, whatever is typed next.
    if (twin && !usable(twin)) keep(el);
    return !!twin;
  };
  /** The page, the open shadow roots in it and its frames of the same site. */
  const allRoots = () => {
    const roots = [document];
    // Looked through a few times a second, so a page of more parts than this isn't searched to its end.
    let left = 50000;
    for (let i = 0; i < roots.length && left > 0; i++) {
      const walk = document.createTreeWalker(roots[i], NodeFilter.SHOW_ELEMENT);
      for (let el = walk.nextNode(); el && left > 0; el = walk.nextNode(), left--) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        else if (el.localName === "iframe" || el.localName === "frame") {
          try { if (el.contentDocument) roots.push(el.contentDocument); } catch {}
        }
      }
    }
    return roots;
  };
  /** Remembers every password field before a "show password" makes it a plain one; gives the parts it went through. */
  const findSecrets = () => {
    const all = allRoots();
    for (const root of all) for (const el of root.querySelectorAll("input[type=password]")) keep(el);
    return all;
  };
  const labelOf = (el) => {
    const by = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map((id) => el.getRootNode().getElementById?.(id)?.textContent ?? "").join(" ");
    // A label around a list holds the list's own words too: only the words before it count.
    const label = [...(el.labels ?? [])].map((l) => [...l.childNodes].filter((n) => !n.contains(el)).map((n) => n.textContent).join(" ")).join(" ");
    return line(by, 120) || line(el.getAttribute("aria-label"), 120) || line(label, 120) || line(el.getAttribute("placeholder"), 120) || line(el.getAttribute("title"), 120) || line(el.getAttribute("name"), 120);
  };
  const kindOfField = (el) => {
    if (!el || el.disabled) return null;
    if (el.localName === "select") return "select";
    if (el.localName === "textarea") return "textarea";
    if (el.localName === "input") return /^(button|submit|reset|image|checkbox|radio|file|hidden)$/.test(el.type) ? null : el.type;
    return el.isContentEditable ? "text" : null;
  };

  // ---- Saved logins. What a page calls its fields is only a guess, so a list may show at one that isn't a login; it is
  // the address of this very frame that says which logins fit, and that is asked again at the moment of filling.
  /** The fields a list was offered at, under names the page can't know: a new page has none of them. */
  const offered = new Map();
  const marks = new WeakMap();
  /** The address this frame's script runs under; "" for one that is sealed or made by another page. */
  const originOf = (el) => {
    const w = el?.ownerDocument?.defaultView ?? window;
    return w.origin === w.location.origin && /^https?:/.test(w.origin) ? w.origin : "";
  };
  const usable = (el) => {
    if (el.localName !== "input" || el.disabled || el.readOnly) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && s.visibility !== "hidden" && s.display !== "none";
  };
  const says = (el, words) => words.test(el.autocomplete ?? "");
  const isPassword = (el) => usable(el) && !says(el, /one-time-code/) && isSecret(el);
  const isName = (el) => usable(el) && /^(text|email|tel)$/.test(el.type) && !secrets.has(el) && !says(el, /one-time-code/);
  /** A form's own list, also when one of its fields is named "elements". */
  const elementsOf = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get;
  /** The fields that belong together: those of the form, else of the page or shadow root around it. */
  const around = (el) => [...(el.form ? elementsOf.call(el.form) : el.getRootNode().querySelectorAll("input"))].filter((e) => e.localName === "input");
  /** The name and password fields of the login `el` is a part of; null when it isn't one, or is for a new password. */
  const loginAt = (el) => {
    if (el?.localName !== "input") return null;
    const all = around(el), passwords = all.filter(isPassword);
    if (passwords.length > 1 || passwords.some((p) => says(p, /new-password/))) return null;
    const pass = passwords[0] ?? null;
    if (pass) {
      const name = all.slice(0, all.indexOf(pass)).filter(isName).at(-1) ?? null;
      return el === pass || el === name ? { name, pass } : null;
    }
    // Only a name yet: the password comes on the next page.
    const words = [el.name, el.id, el.autocomplete, el.placeholder, labelOf(el)].join(" ");
    return isName(el) && !/search/i.test(words) && (el.type === "email" || /user|e-?mail|log-?in|account|identifier/i.test(words)) ? { name: el, pass: null } : null;
  };
  /** Where it is, in this frame's own pixels: also for one in a frame of the same site inside it. */
  const placeOf = (el) => {
    const r = el.getBoundingClientRect(), v = view();
    let x = r.left - v.x, y = r.top - v.y;
    for (let w = el.ownerDocument.defaultView; w && w !== window && w.frameElement; w = w.parent) {
      const f = w.frameElement, b = f.getBoundingClientRect();
      x += b.left + f.clientLeft;
      y += b.top + f.clientTop;
    }
    return { x, y, w: r.width, h: r.height };
  };
  const loginNow = (el) => {
    const origin = originOf(el);
    if (!origin || !loginAt(el)) return null;
    if (!marks.has(el)) marks.set(el, crypto.randomUUID?.() ?? `${Math.random()}${Math.random()}`);
    offered.set(marks.get(el), el);
    return { mark: marks.get(el), origin, at: placeOf(el) };
  };
  /** The field with this name, while it still has the cursor in a page of `origin`. */
  const offeredAt = (mark, origin) => {
    const el = offered.get(mark), at = focused();
    if (!el?.isConnected || at.frame || at.el !== el || originOf(el) !== origin) return null;
    return loginAt(el);
  };
  /** Before a password is fetched: whether the list's field is still there, and whether it needs one. */
  ck.wants = (mark, origin) => {
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return "frame";
    const l = offeredAt(mark, origin);
    return l ? { there: true, password: !!l.pass } : { there: false };
  };
  const putIn = (el, text) => {
    el.value = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  /** Fills the login the user picked. Everything is looked at again in the same breath: false, and nothing filled, when it no longer fits. */
  ck.signIn = (mark, origin, name, password) => {
    const l = offeredAt(mark, origin);
    if (!l) return false;
    if (l.name && name) putIn(l.name, name);
    // The page heard of the name and may have changed.
    if (password === null) return true;
    if (!l.pass?.isConnected || !isPassword(l.pass) || originOf(l.pass) !== origin) return false;
    keep(l.pass);
    putIn(l.pass, password);
    return true;
  };
  /**
   * What stands in the login the user is about to send, for "Save password?". Asked for only right before a tap or Return
   * on a page the user typed in. One without a password is the first page of two.
   */
  ck.typed = () => {
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return "frame";
    const here = at.el?.localName === "input" && (isPassword(at.el) || isName(at.el)) ? at.el : null;
    const all = here ? around(here) : [...document.querySelectorAll("input")];
    const passwords = all.filter((e) => isPassword(e) && e.value);
    // A change of password: the new one is said twice, or is the one marked as new, or follows the old one.
    const fresh = passwords.filter((p) => says(p, /new-password/));
    const twice = passwords.find((p, i) => passwords.slice(i + 1).some((q) => q.value === p.value));
    const pass = fresh[0] ?? twice ?? passwords[passwords.length > 1 ? 1 : 0];
    const origin = originOf(pass ?? here);
    if (!origin) return null;
    const names = pass ? all.slice(0, all.indexOf(passwords[0])).filter((e) => isName(e) && e.value) : [];
    // The second page of two often still holds the name, where nobody sees it.
    const kept = all.find((e) => e.value && !secrets.has(e) && e.type !== "password" && says(e, /username|email/));
    const name = names.at(-1) ?? kept ?? (pass ? null : here && loginAt(here)?.name);
    const user = String(name?.value ?? "").trim().slice(0, 300);
    return pass || user ? { origin, user, password: pass ? pass.value.slice(0, 1000) : "" } : null;
  };
  /** Whether this page, or a frame of the same site in it, still asks for a password. */
  ck.asks = () => findSecrets().some((root) => [...root.querySelectorAll("input")].some(isPassword));

  /** A passkey was asked for since the last look (page.rs says so with this event). */
  let passkey = false;
  ck.hear = (name) => document.addEventListener(name, () => { passkey = true; });
  /** What has the cursor, and the page's title. The value of a password field never leaves the page. */
  ck.field = () => {
    findSecrets();
    const v = view();
    const out = { field: null, title: line(document.title, 300), w: v.w, h: v.h, passkey, login: null };
    passkey = false;
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return { ...out, frame: true, at: placeOf(at.el) };
    const el = at.el, kind = kindOfField(el);
    if (!kind) return out;
    // A page can build a form that trips this: no list then, and the field still works.
    try { out.login = loginNow(el); } catch {}
    const f = { kind: kind === "textarea" ? "text" : kind, label: labelOf(el), value: "", password: isSecret(el) || isTwin(el), multiline: kind === "textarea" || (!("value" in el)) };
    if (kind === "select") {
      f.options = [...el.options].slice(0, C.options).map((o) => ({ label: line(o.label || o.text, 200), disabled: o.disabled || !!o.closest("optgroup")?.disabled, selected: o.selected }));
      f.value = line(el.selectedOptions[0]?.label, 200);
    } else if (!f.password) f.value = String("value" in el ? el.value : el.innerText).slice(0, C.value);
    return { ...out, field: f };
  };

  const changed = (el) => {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  /** Gets the focused field ready for new text: "set" (done here), "type" (all of it is selected now), "none", "frame". */
  ck.fill = (text) => {
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return "frame";
    const el = at.el, kind = kindOfField(el);
    if (!kind || kind === "select" || el.readOnly) return "none";
    if (/^(color|date|datetime-local|month|week|time|range)$/.test(kind)) {
      el.value = text;
      changed(el);
      return "set";
    }
    if (el.select) el.select();
    else el.ownerDocument.getSelection().selectAllChildren(el);
    return "type";
  };
  /** Picks an option of the focused list; `step`: that many options up or down from the one it has. */
  ck.choose = (index, step) => {
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return "frame";
    const el = at.el;
    if (el?.localName !== "select" || el.disabled) return "none";
    let i = index;
    if (step) {
      i = el.selectedIndex + step;
      while (el.options[i]?.disabled) i += step;
    }
    const o = el.options[i];
    if (!o || o.disabled || o.closest("optgroup")?.disabled) return "none";
    if (el.multiple) o.selected = !o.selected;
    else if (el.selectedIndex === i) return "set";
    else el.selectedIndex = i;
    changed(el);
    return "set";
  };
  /** What typing would reach: "field", "select", "window" (a date or colour), "none", "frame". */
  ck.target = () => {
    const at = focused();
    ck.frame = at.frame ? at.el : null;
    if (at.frame) return "frame";
    const kind = kindOfField(at.el);
    return !kind ? "none" : kind === "select" ? "select" : opensWindow(at.el) ? "window" : "field";
  };
  return ck;
})()
