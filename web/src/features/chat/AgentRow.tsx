import { useEffect, useState } from "react";
import { api, type AgentInfo, type AgentStep, type SessionEntry } from "../../lib/api";
import { duration, fullTime } from "../../lib/time";
import { CutLabel, ToolRow } from "./ToolRows";
import { Markdown } from "./Transcript";

/** Rows the user opened; module-level so they stay open across live refreshes and ticket switches. */
const opened = new Set<string>();

const STATUS_LABEL: Record<AgentInfo["status"], string> = { running: "running", done: "done", failed: "failed", stopped: "stopped" };

/** Subagents started in a row of the conversation, one expandable row each. */
export function AgentRows({ slug, ticketId, items, old, chatId }: { chatId?: string; slug: string; ticketId: string; items: SessionEntry[]; old: boolean }) {
  return (
    <div className={`agents${old ? " inherited" : ""}`}>
      {items.map((e) => e.agent && <AgentRow key={e.uuid} slug={slug} ticketId={ticketId} agent={e.agent} chatId={chatId} />)}
    </div>
  );
}

function AgentRow({ slug, ticketId, agent: a, chatId }: { chatId?: string; slug: string; ticketId: string; agent: AgentInfo }) {
  const [open, setOpen] = useState(() => opened.has(a.toolUseId));
  // All steps, once the user asked for them ("show all"); refetched while the agent keeps adding steps.
  const [all, setAll] = useState<AgentStep[] | null>(null);
  const [loading, setLoading] = useState(false);
  const running = a.status === "running";
  const now = useTicker(running);

  // A live refresh may slide the server's tail past previously loaded steps.
  const [previous, setPrevious] = useState<{ end: number; steps: AgentStep[] } | null>(null);
  const tailStart = a.stepCount - a.steps.length;
  const earlier = previous?.end === tailStart ? previous.steps : [];
  const [failed, setFailed] = useState(false);
  const wantAll = !chatId && all !== null;
  useEffect(() => {
    if (!wantAll || a.stepCount <= (all?.length ?? 0)) return;
    api.agent(slug, ticketId, a.toolUseId).then((full) => setAll(full.steps)).catch(() => {});
  }, [wantAll, a.stepCount]);

  const showAll = () => {
    setLoading(true);
    if (chatId) {
      setFailed(false);
      api.chatAgentSteps(slug, chatId, a.chatIndex!, a.toolUseId, hidden)
        .then(page => setPrevious({ end: tailStart, steps: [...page, ...earlier] }))
        .catch(() => setFailed(true)).finally(() => setLoading(false));
      return;
    }
    api.agent(slug, ticketId, a.toolUseId)
      .then((full) => setAll(full.steps))
      .catch(() => {})
      .finally(() => setLoading(false));
  };

  const steps = all ?? (earlier.length ? [...earlier, ...a.steps] : a.steps);
  const hidden = a.stepCount - steps.length;
  const quiet = running ? quietText(a.updatedAt, now) : null;
  const time = duration(a.startedAt, a.endedAt ? new Date(a.endedAt).getTime() : running ? now : new Date(a.updatedAt).getTime());
  return (
    <div className={`agent ${a.status}`}>
      <details open={open}
        onToggle={(e) => {
          const isOpen = e.currentTarget.open;
          if (isOpen) opened.add(a.toolUseId);
          else opened.delete(a.toolUseId);
          setOpen(isOpen);
        }}>
        <summary>
          <span className="agent-chev" aria-hidden>▶</span>
          <StatusIcon status={a.status} />
          <span className="agent-name">{a.description}</span>
          {/* One group so the phone can put status, time and steps on a second line under the name. */}
          <span className="agent-info">
            {a.type && <span className="agent-type">{a.type}</span>}
            <span className={`agent-pill ${a.status}`}>{STATUS_LABEL[a.status]}</span>
            <span className="agent-meta" title={`Started ${fullTime(a.startedAt)}${a.background ? " · in the background" : ""}`}>
              {time}{a.stepCount > 0 && ` · ${a.stepCount} step${a.stepCount === 1 ? "" : "s"}`}
            </span>
            {quiet && <span className="agent-quiet" title="Time since this helper's last step: a long wait (a build, tests, a sleep) or a stuck helper">{quiet}</span>}
          </span>
        </summary>
        {open && (
          <div className="agent-body">
            {hidden > 0 && (!chatId || a.chatIndex !== undefined) && (
              <button className="link-btn agent-more" onClick={showAll} disabled={loading}>
                {loading ? "Loading…" : failed ? "Retry earlier steps" : chatId ? "Show earlier steps" : `Show all ${a.stepCount} steps`}
              </button>
            )}
            {steps.length > 0 ? (
              <ul className="agent-steps">
                {steps.map((s, i) => {
                  const cur = running && s.kind === "tool" && i === steps.length - 1 && s.text === a.current;
                  if (s.kind === "text") return <li key={hidden + i} className="txt">{s.text}</li>;
                  return (
                    <li key={hidden + i} className="tool">
                      <ToolRow slug={slug} ticketId={ticketId} live={running} load={chatId ? id => api.chatTool(slug, chatId, id) : undefined}
                        item={{ key: s.id ?? `${a.toolUseId}:${hidden + i}`, label: s.text, toolUseId: s.id, error: s.error, current: cur }} />
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="agent-empty">{a.path ? `Codex recorded ${a.path} without individual steps.` : running ? "Starting…" : "No steps recorded."}</div>
            )}
            {a.result && <div className="agent-result"><h6>Result</h6><Markdown text={a.result} /></div>}
            {a.error && <div className="agent-result error"><h6>{a.status === "stopped" ? "Stopped" : "Error"}</h6>{a.error}</div>}
            {!a.result && !a.error && a.status === "stopped" && (
              <div className="agent-result error"><h6>Stopped</h6>The extra agent stopped before it reported back.</div>
            )}
          </div>
        )}
      </details>
      {/* The closed <details> hides everything but its summary, so the live step sits outside it. */}
      {running && a.current && !open && <div className="agent-now" title={a.current}><CutLabel text={a.current} whole={false} /></div>}
    </div>
  );
}

/** "last step 4m ago" while a running helper has gone a minute or more without a new step, so a long wait doesn't look
 *  like steady work (and a stuck helper shows); null before that. */
export function quietText(updatedAt: string, now: number): string | null {
  const s = Math.floor((now - new Date(updatedAt).getTime()) / 1000);
  if (!(s >= 60)) return null;
  return `last step ${s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`} ago`;
}

/** A running subagent shows a still dot (the turn's avatar ring is the chat's one moving thing); finished ones keep their mark. */
function StatusIcon({ status }: { status: AgentInfo["status"] }) {
  if (status === "running") return <span className="agent-icon running" role="img" aria-label="running">●</span>;
  return <span className={`agent-icon ${status}`} aria-hidden>{status === "done" ? "✓" : status === "failed" ? "✕" : "■"}</span>;
}

/** Ticks every second while `on`, for the running timer. */
function useTicker(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}
