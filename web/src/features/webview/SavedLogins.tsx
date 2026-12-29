import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { KeyIcon } from "../../components/icons";
import { useLayer } from "../../lib/layers";
import type { WebLogins, WebSave } from "./webTalk";

/** The dots stand for a password that never gets here. */
const DOTS = "••••••••";
const GAP = 4;

/**
 * The saved logins for the field the user is in: under it on a computer (`under`), above the typing box on a phone. The
 * keyboard stays where it is: the arrows choose here, Return takes the chosen one, and every other key goes on.
 */
export function LoginList({ logins, under, onPick, onClose }: { logins: WebLogins; under?: boolean; onPick: (id: string) => void; onClose: () => void }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(-1);
  const { list } = logins;
  useLayer(onClose);
  const now = useRef({ at, onPick });
  now.current = { at, onPick };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || !(e.target as Element).closest?.(".wv-keys, #wv-type")) return;
      const { at } = now.current;
      if (e.key === "ArrowDown") setAt((at + 1) % list.length);
      else if (e.key === "ArrowUp" && at >= 0) setAt(at - 1);
      else if (e.key === "Enter" && at >= 0 && list[at]) now.current.onPick(list[at].id);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [list]);
  useEffect(() => { if (at >= 0) box.current?.querySelectorAll("[role=option]")[at]?.scrollIntoView({ block: "nearest" }); }, [at]);

  // Under the field, or over it when there is more room; always inside the page's view.
  const [place, setPlace] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const el = box.current, view = el?.parentElement, pic = view?.querySelector("canvas")?.getBoundingClientRect();
    if (!under || !el || !view || !pic) return;
    const f = { x: logins.at.x * pic.width, y: logins.at.y * pic.height, w: logins.at.w * pic.width, h: logins.at.h * pic.height };
    const below = view.clientHeight - (f.y + f.h) - 2 * GAP, above = f.y - 2 * GAP;
    const down = below >= Math.min(el.scrollHeight, 160) || below >= above;
    const width = Math.min(Math.max(f.w, 280), view.clientWidth - 2 * GAP);
    setPlace({
      width, left: Math.max(GAP, Math.min(view.clientWidth - width - GAP, f.x)), maxHeight: Math.max(60, Math.min(320, down ? below : above)),
      ...(down ? { top: Math.max(GAP, f.y + f.h + GAP) } : { bottom: view.clientHeight - f.y + GAP }),
    });
  }, [logins, under]);

  return (
    <div ref={box} className={`wv-logins${under ? " under" : ""}`} style={place}
      // A press here leaves the cursor in the page's field, and the phone's keyboard open until a login is picked.
      onMouseDown={(e) => e.preventDefault()}>
      <div role="listbox" aria-label={`Saved passwords for ${logins.site}`}>
        {list.map((l, i) => (
          <button key={l.id} type="button" role="option" id={`${id}${i}`} aria-selected={i === at} tabIndex={-1} className="wv-login" onClick={() => onPick(l.id)}>
            <KeyIcon size={16} />
            <span><b>{l.name || "No user name"}</b><small>{l.site || DOTS}</small></span>
          </button>
        ))}
      </div>
      <p className="muted small">Saved passwords for {logins.site}, {logins.account ? "from Google" : "from this browser"}</p>
      <span className="sr-only" role="status">{at < 0 ? `${list.length === 1 ? "1 saved login" : `${list.length} saved logins`}. Press the down arrow to choose.` : `${list[at]?.name || "No user name"}, ${at + 1} of ${list.length}`}</span>
    </div>
  );
}

/** After a sign-in with a new password. It leaves the page usable, and takes no keys from it. */
export function SaveBox({ save, browser, onAnswer }: { save: WebSave; browser: string; onAnswer: (what: "save" | "no" | "never") => void }) {
  const id = useId();
  useLayer(() => onAnswer("no"));
  return (
    <section className="wv-save" role="dialog" aria-labelledby={`${id}t`} aria-describedby={`${id}d`}>
      <h3 id={`${id}t`}>{save.update ? "Update" : "Save"} password for {save.site}?</h3>
      <p>{save.name || "No user name"}<br /><span aria-hidden>{DOTS}</span></p>
      <p className="muted small" id={`${id}d`}>{save.account ? "Goes to your Google account, so your other browsers get it too." : `Saved in the browser “${browser}” only, not in a Google account.`}</p>
      <div>
        <button type="button" className="btn primary" onClick={() => onAnswer("save")}>{save.update ? "Update" : "Save"}</button>
        <button type="button" className="btn" onClick={() => onAnswer("no")}>Not now</button>
        <button type="button" className="btn ghost" onClick={() => onAnswer("never")}>Never for this site</button>
      </div>
      <span className="sr-only" role="status">{save.update ? "Update" : "Save"} password for {save.site}?</span>
    </section>
  );
}
