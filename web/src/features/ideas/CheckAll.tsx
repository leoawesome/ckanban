import { useLayoutEffect, useRef, useState } from "react";
import type { Idea, IdeaCard } from "../../lib/api";
import { checkIdeas } from "./checkIdeas";
import { checkAllText } from "./ideasText";

// Keep the operation above the popover so dismissal and reopening cannot
// start a second send. Each owner is keyed by board and ticket.
export function useCheckAll(slug: string, ticketId: string, open: Idea[]) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof checkIdeas>>>();
  const [sent, setSent] = useState(new Map<string, string>());
  const confirmed = (id: string, card?: IdeaCard) => !!card?.at && sent.get(id) === card.at;
  const going = useRef(false);
  const targets = result ? open.filter(i => result.retry.some(r => r.id === i.id)) : open;
  const send = async (onSuccess?: () => void, selection = targets) => {
    if (going.current || !selection.length) return;
    going.current = true;
    setBusy(true);
    try {
      const next = await checkIdeas(slug, ticketId, selection);
      if (next.sent.size) setSent(previous => {
        // Bounded like the ticket’s 30 retained ideas, even on a long-lived card.
        return new Map([...previous, ...next.sent].slice(-30));
      });
      // A single action must not discard retry options for unrelated rows.
      const remaining = targets.filter(i => result && !selection.some(s => s.id === i.id));
      if (remaining.length) {
        next.retry.push(...remaining);
        next.message = [next.message, `Still open: ${remaining.map(i => i.title).join(", ")}`].filter(Boolean).join("\n");
      }
      if (result?.uncertain.length) {
        next.uncertain.push(...result.uncertain);
        next.message = [next.message, ...result.uncertain].filter(Boolean).join("\n");
      }
      if (!next.message) onSuccess?.();
      setResult(next.message ? next : undefined);
    } finally {
      going.current = false;
      setBusy(false);
    }
  };
  return { busy, result, send, confirmed, single: (idea: Idea) => send(undefined, [idea]), count: targets.length, clear: () => setResult(undefined) };
}

export function CheckAll({ check, onDone }: {
  check: ReturnType<typeof useCheckAll>;
  onDone?: () => void;
}) {
  const { busy, result, send, count, clear } = check;
  const button = useRef<HTMLButtonElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (result && !busy && (document.activeElement === document.body || panel.current?.contains(document.activeElement))) {
      (button.current ?? dismiss.current)?.focus();
    }
  }, [result, busy]);
  if (!result && !busy && count < 2) return null;
  return (
    <div ref={panel}>
      {result && <div className="idea-why" role="alert" style={{ whiteSpace: "pre-line" }}>{result.message}</div>}
      {(busy || count > 0) && (
        <button ref={button} type="button" className="btn small idea-check-all" disabled={busy}
          onClick={e => {
            e.stopPropagation();
            const origin = e.currentTarget;
            void send(() => { if (origin.isConnected) onDone?.(); });
          }}>
          {busy ? "Sending…" : result ? `Retry ${count} ${count === 1 ? "idea" : "ideas"}` : checkAllText(count)}
        </button>
      )}
      {result && <button ref={dismiss} type="button" className="btn ghost small idea-check-all" disabled={busy}
        onClick={e => { e.stopPropagation(); clear(); }}>Dismiss notice</button>}
    </div>
  );
}
