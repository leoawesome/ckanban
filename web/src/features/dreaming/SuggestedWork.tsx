import { useEffect, useRef, useState } from "react";
import { api, type Suggestion, type Suggestions } from "../../lib/api";
import { BulbIcon, MoreIcon } from "../../components/icons";
import { MenuSheet } from "../../components/MenuSheet";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { useLayer } from "../../lib/layers";
import { startedText } from "./dreamText";

/**
 * "Suggested": at most three ideas that runs left alone and the night checked, over Backlog's cards. Start makes a card
 * in Planning, Not now drops the idea for good; both can be undone. Nothing to suggest: nothing is drawn.
 */
export function SuggestedWork({ slug, value, onChange, onReload }: {
  slug: string;
  value: Suggestions;
  /** The board's answer, with the board it is about: the page may show another one by then. */
  onChange: (slug: string, value: Suggestions) => void;
  onReload: () => void;
}) {
  // One answer at a time for each: set before the first await, so a double tap sends once.
  const going = useRef(new Set<string>());
  const [busy, setBusy] = useState<Record<string, "start" | "no">>({});
  const answer = async (x: Suggestion, act: "start" | "no") => {
    if (going.current.has(x.id)) return;
    going.current.add(x.id);
    setBusy((b) => ({ ...b, [x.id]: act }));
    try {
      onChange(slug, await api.answerSuggestion(slug, x.id, act));
      const undo = () => {
        api.answerSuggestion(slug, x.id, "undo").then((v) => onChange(slug, v)).catch((e) => tapFailed(e, "undo the answer to", x.title));
      };
      toast(act === "start" ? <>Moved to Planning: <b>{x.title}</b></> : <>Won’t be suggested again: <b>{x.title}</b></>, { action: { label: "Undo", run: undo } });
    } catch (e) {
      tapFailed(e, act === "start" ? "start" : "drop", x.title);
      onReload();
    } finally {
      going.current.delete(x.id);
      setBusy(({ [x.id]: _, ...rest }) => rest);
    }
  };
  if (!value.items.length) return null;
  return (
    <section className="sugg" role="listitem" aria-label="Suggested">
      <div className="sugg-head">
        <BulbIcon size={16} />
        <h3>Suggested</h3>
        <SuggestedMenu value={value} onOff={async () => {
          try {
            await api.setDreaming({ suggest: { [slug]: false } });
            onChange(slug, { ...value, on: false, items: [] });
            toast("Suggestions are off for this board. You can turn them on in Dreaming’s settings.");
          } catch (e) {
            tapFailed(e, "turn off suggestions");
          }
        }} />
      </div>
      <ul className="sugg-list">
        {value.items.map((x) => (
          <li key={x.id} className="sugg-item">
            <b className="sugg-title">{x.title}</b>
            <p className="sugg-why">{x.why}</p>
            <div className="sugg-foot">
              <span className="sugg-from" title={`From “${x.from.title}”`}>{x.size} · from “{x.from.title}”</span>
              <span className="sugg-acts">
                <button type="button" className="btn ghost" aria-label={`Not now: ${x.title}`} disabled={x.id in busy} onClick={() => void answer(x, "no")}>Not now</button>
                <button type="button" className="btn" aria-label={`Start: ${x.title}`} disabled={x.id in busy} onClick={() => void answer(x, "start")}>{busy[x.id] === "start" ? "Starting…" : "Start"}</button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** ⋯: how many were started, and the switch. A bottom sheet on a phone. */
function SuggestedMenu({ value, onOff }: { value: Suggestions; onOff: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  useLayer(() => { setOpen(false); button.current?.focus(); }, { active: open });
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => item.current?.focus());
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <div className="sugg-more" ref={root}>
      <button ref={button} type="button" className="icon-btn" aria-label="More for suggestions" title="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}><MoreIcon size={16} /></button>
      {open && (
        <MenuSheet onClose={() => setOpen(false)}>
          <div className="inbox-menu sugg-menu" role="menu" aria-label="Suggestions">
            <p className="sugg-count">{startedText(value)}</p>
            <button ref={item} type="button" role="menuitem" className="menu-item" onClick={() => { setOpen(false); void onOff(); }}><span className="menu-label">Turn off suggestions</span></button>
          </div>
        </MenuSheet>
      )}
    </div>
  );
}
