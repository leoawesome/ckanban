// The Memory page's last box: the weekly clean-up with "Clean up now", and every change of the memory with Undo. Nothing
// here asks first. Opening it counts the new lessons as seen.
import { useEffect, useState, type ReactNode } from "react";
import { api, type LearnSource, type MemoryChange, type MemoryChanges } from "../../lib/api";
import { fullTime } from "../../lib/time";
import { LoadState } from "../../components/formParts";
import { ChevronRightIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { Pager } from "../schedules/RoutinePage";
import { changedBy, changeText, sameWords, shortDate } from "./memoryText";

const PAGE = 20;

type Links = { onOpenTicket?: (id: string) => void; onOpenHuddle?: (ticketId: string, huddleId?: string) => void };

export function CleanUp({ slug, changes, onChanged, ...links }: Links & {
  slug: string;
  changes: { value: MemoryChanges | null; error: string | null; load: (retry?: boolean) => Promise<void>; put: (v: MemoryChanges) => void };
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [from, move] = useState(0);
  const { value: v, put } = changes;
  const fresh = v?.newCount ?? 0;
  useEffect(() => { if (open && fresh) api.learnedSeen(slug).then(put, () => {}); }, [open, fresh, slug, put]);
  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await work();
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  const clean = () => act("clean", async () => {
    put(await api.cleanMemory(slug));
    toast("Clean-up started. It takes about a minute.");
  });
  const undo = (c: MemoryChange) => act(c.id, async () => {
    await api.undoLearned(slug, c.id, !!c.undoneAt);
    onChanged();
  });
  const all = v?.changes ?? [];
  // A list that got shorter shows its last page.
  const offset = Math.min(from, Math.max(0, Math.ceil(all.length / PAGE) - 1) * PAGE);
  const page = { offset, total: all.length, rows: all.slice(offset, offset + PAGE) };
  return (
    <section className="mem-view" aria-label="Clean-up and changes">
      <div className="tp-box">
        <button type="button" className="mem-line-b mem-g" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>Clean-up and changes{fresh > 0 && <span className="need-chip">{fresh} new</span>}</span><ChevronRightIcon size={16} />
        </button>
        {open && (changes.error || !v) && <LoadState error={changes.error} rows={3} onRetry={() => void changes.load(true)} />}
        {open && v && (
          <>
            <div className="mem-item mem-clean">
              <p>Runs every week. {v.cleaner ? `@${v.cleaner}` : "A teammate"} merges repeats, shortens long lines and takes out old ones. Everything it changes is listed here, with Undo.</p>
              {v.cleanedAt && <p className="tp-muted">Last clean-up {shortDate(v.cleanedAt)}</p>}
              {v.cleanError && !v.cleaning && <p role="alert" className="tp-alert">The last clean-up stopped: {v.cleanError}</p>}
              <div className="mem-acts"><button type="button" className="btn" disabled={v.cleaning || busy === "clean"} onClick={() => void clean()}>{v.cleaning ? "Cleaning up…" : "Clean up now"}</button></div>
            </div>
            {!all.length && <p className="mem-item tp-quiet">Nothing changed yet.</p>}
            {page.rows.map((c) => (
              <div key={c.id} className={`mem-item mem-change${c.undoneAt ? " undone" : ""}`}>
                <div className="tp-grow">
                  <p className="mem-t">{changeText(c)}</p>
                  <p className="tp-muted"><time dateTime={c.at} title={fullTime(c.at)}>{shortDate(c.at)}</time><Why c={c} {...links} /></p>
                  {c.kind !== "removed" && c.kind !== "forgot" && c.old.length > 0 && !sameWords(c) && (
                    <details className="mem-old" open={c.kind === "clash"}>
                      <summary><ChevronRightIcon size={14} />{c.kind === "clash" ? "The two rules" : "What it said before"}</summary>
                      <ul>{c.old.map((o, i) => <li key={i}>{o}</li>)}</ul>
                    </details>
                  )}
                </div>
                {c.undo && <button type="button" className="btn" disabled={busy === c.id} aria-label={`${c.undoneAt ? "Redo" : "Undo"}: ${changeText(c)}`} onClick={() => void undo(c)}>{c.undoneAt ? "Redo" : "Undo"}</button>}
              </div>
            ))}
            <Pager page={page} move={move} label="Pages of changes" />
          </>
        )}
      </div>
    </section>
  );
}

/** ", you corrected this on “A”" or ", clean-up: They ask for the same step." */
function Why({ c, ...links }: Links & { c: MemoryChange }) {
  if (c.sources?.length) return <>, <Sources sources={c.sources} {...links} /></>;
  const by = changedBy(c);
  return <>{by && `, ${by[0].toLowerCase()}${by.slice(1)}`}{c.why && `${by ? ": " : ", "}${c.why}`}{!!c.moved?.length && `. Now facts: ${c.moved.map((m) => `“${m}”`).join(", ")}`}</>;
}

/** Where a lesson came from: "you corrected this on “A” and “B”", "from meetings on “A”". */
function Sources({ sources, onOpenTicket, onOpenHuddle }: Links & { sources: LearnSource[] }) {
  // One per ticket or meeting.
  const list = [...new Map(sources.map((s) => [s.key, s])).values()];
  const meeting = list[0].kind === "huddle";
  const go = (s: LearnSource) => (s.kind === "huddle" ? s.ticket && onOpenHuddle && (() => onOpenHuddle(s.ticket!, s.id)) : onOpenTicket && (() => onOpenTicket(s.id)));
  const titles: ReactNode[] = list.map((s, i) => {
    const open = go(s);
    return <span key={s.key}>{i > 0 && (i === list.length - 1 ? " and " : ", ")}{open ? <button type="button" className="link-btn" onClick={open}>“{s.title}”</button> : <>“{s.title}”</>}</span>;
  });
  return <>{meeting ? "from a meeting on " : "you corrected this on "}{titles}</>;
}
