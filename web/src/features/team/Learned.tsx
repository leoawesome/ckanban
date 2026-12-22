// The Memory page's Recent changes (lessons the board saved on its own, and what its weekly tidy changed) and Seen once
// (lessons that wait for a second time). Both show a page at a time; everything has Undo and nothing asks first.
import { useState } from "react";
import { api, type LearnCandidate, type LearnChange, type LearnedView, type LearnSource } from "../../lib/api";
import { fullTime, timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { Pager } from "../schedules/RoutinePage";

const PAGE = 20;

type Links = { onOpenTicket?: (id: string) => void; onOpenHuddle?: (ticketId: string, huddleId?: string) => void };
type Props = Links & { slug: string; view: LearnedView; onChanged: () => void };

/** One page of `all`; a list that got shorter shows its last page. */
function usePaged<T>(all: T[]) {
  const [at, move] = useState(0);
  const offset = Math.min(at, Math.max(0, Math.ceil(all.length / PAGE) - 1) * PAGE);
  return { page: { offset, total: all.length, rows: all.slice(offset, offset + PAGE) }, move };
}

function useAct(onChanged: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await work();
      onChanged();
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return { busy, act };
}

/** What the tidy did, before its reason. */
const did = (c: LearnChange) => c.kind === "saved" ? "Saved" : c.kind === "merged" ? `Merged ${c.old.length} notes into one`
  : c.kind === "rewrote" ? "Rewritten in general words" : c.kind === "sharpened" ? "Made sharper after the same mistake came back" : "Removed";

export function RecentChanges({ slug, view, onChanged, ...links }: Props) {
  const { busy, act } = useAct(onChanged);
  const all = [...view.saved, ...view.cleaned].sort((a, b) => b.at.localeCompare(a.at));
  const { page, move } = usePaged(all);
  if (!all.length) return <p className="tp-quiet">Nothing changed yet. When you correct the same thing twice, it shows up here.</p>;
  return (
    <>
      <div className="tp-box">
        {page.rows.map((c) => (
          <div key={c.id} className={`ln-row${c.undoneAt ? " undone" : ""}`}>
            <div className="ln-main">
              <div className="ln-text">{c.text}</div>
              <div className="ln-src">
                {did(c)}{c.why ? `: ${c.why}` : ""} · {c.where}{!!c.sources?.length && <> · <Sources sources={c.sources} {...links} /></>} · <When at={c.at} />
              </div>
              {c.kind !== "removed" && c.old.length > 0 && (
                <details className="ln-old">
                  <summary>{c.old.length === 1 ? "Before" : `The ${c.old.length} notes before`}</summary>
                  <ul>{c.old.map((o, i) => <li key={i}>{o}</li>)}</ul>
                </details>
              )}
            </div>
            <button type="button" className="btn" disabled={busy === c.id} aria-label={`${c.undoneAt ? "Redo" : "Undo"}: ${c.text}`}
              onClick={() => void act(c.id, () => api.undoLearned(slug, c.id, !!c.undoneAt))}>{c.undoneAt ? "Redo" : "Undo"}</button>
          </div>
        ))}
      </div>
      <Pager page={page} move={move} label="Recent changes pages" />
    </>
  );
}

export function SeenOnce({ slug, view, onChanged, ...links }: Props) {
  const { busy, act } = useAct(onChanged);
  const { page, move } = usePaged(view.watching);
  const drop = (c: LearnCandidate) => act(c.id, async () => {
    await api.learnedLesson(slug, c.id, "drop");
    toast("Dropped", { action: { label: "Undo", run: () => void act(c.id, () => api.learnedLesson(slug, c.id, "keep")) } });
  });
  if (!view.watching.length) return <p className="tp-quiet">Nothing waiting for a second time.</p>;
  return (
    <>
      <div className="tp-box">
        {page.rows.map((c) => (
          <div key={c.id} className="ln-row">
            <div className="ln-main">
              <div className="ln-text">{c.text}</div>
              <div className="ln-src">Seen 1 of 2 times · <Sources sources={c.sources} {...links} /> · <When at={c.lastAt} /></div>
            </div>
            <div className="ln-acts">
              {c.general && <button type="button" className="btn" disabled={busy === c.id} aria-label={`Save now: ${c.text}`} onClick={() => void act(c.id, () => api.learnedLesson(slug, c.id, "save"))}>Save now</button>}
              <button type="button" className="btn" disabled={busy === c.id} aria-label={`Drop: ${c.text}`} onClick={() => void drop(c)}>Drop</button>
            </div>
          </div>
        ))}
      </div>
      <Pager page={page} move={move} label="Seen once pages" />
    </>
  );
}

function When({ at }: { at: string }) {
  return <time dateTime={at} title={fullTime(at)}>{timeAgo(at)}</time>;
}

/** Where a lesson came from: "you corrected this on “A” and “B”", "from 2 huddles: “A”, “B”". */
function Sources({ sources, onOpenTicket, onOpenHuddle }: Links & { sources: LearnSource[] }) {
  // One per ticket or huddle, newest last.
  const seen = new Map<string, LearnSource>();
  for (const s of sources) seen.set(s.key, s);
  const list = [...seen.values()];
  if (!list.length) return <>from the board</>;
  const huddle = list[0].kind === "huddle";
  const open = (s: LearnSource) => (s.kind === "huddle" ? s.ticket && onOpenHuddle && (() => onOpenHuddle(s.ticket!, s.id)) : onOpenTicket && (() => onOpenTicket(s.id)));
  const titles = list.map((s, i) => {
    const go = open(s);
    return (
      <span key={s.key}>
        {i > 0 && (i === list.length - 1 ? " and " : ", ")}
        {go ? <button className="link-btn" onClick={go}>“{s.title}”</button> : <>“{s.title}”</>}
      </span>
    );
  });
  const quote = !huddle && list.length === 1 && list[0].quote ? <> (“{clip(list[0].quote)}”)</> : null;
  return huddle
    ? <>{list.length === 1 ? "from a huddle on " : `came up in ${list.length} huddles: `}{titles}</>
    : <>you corrected this on {titles}{quote}</>;
}

const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 80)}…` : s);
