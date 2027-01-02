import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { api, onReconnect, subscribe, type ReminderState } from "../../lib/api";
import { snoozeMorning, snoozeUntil } from "../../lib/snooze";
import { fullTime } from "../../lib/time";
import { RowMore } from "../helper/Inbox";

function morningLabel(until: string) {
  return new Date(until).toDateString() === new Date().toDateString() ? "Today at 9:00" : "Tomorrow at 9:00";
}

function again(until: string) {
  const d = new Date(until), now = Date.now(), minutes = Math.round((d.getTime() - now) / 60_000);
  if (minutes === 60) return "in an hour";
  if (minutes === 7 * 24 * 60) return "in a week";
  if (until === snoozeMorning(now).until) return morningLabel(until).toLowerCase();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return `at ${time}`;
  return `on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} at ${time}`;
}

export function ReminderActions({ bot, id, initial }: { bot: string; id: string; initial: ReminderState }) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const pressing = useRef(false), reads = useRef(0), focus = useRef(false);
  const first = useRef<HTMLButtonElement>(null);
  const job = value.state === "waiting" ? value.job : null;
  useNow(!!job);
  const refresh = async () => {
    const read = ++reads.current;
    try {
      const next = await api.reminderState(bot, id);
      if (reads.current === read) setValue(next);
    } catch {
      // Keep the last known state. Only a failed press needs a message.
    }
  };
  // Also cover search hits and older rows outside the newest page. Only read the changed reminder.
  useEffect(() => {
    const off = subscribe((e) => {
      if ((e.type === "chatpage.updated" && e.reminder === id) || (e.type === "job.updated" && e.id === job)) void refresh();
    });
    const reconnect = onReconnect(() => void refresh());
    return () => { off(); reconnect(); };
  }, [bot, id, job]);
  useEffect(() => {
    setValue((prev) => initial.rev >= prev.rev ? initial : prev);
  }, [initial]);
  useLayoutEffect(() => {
    if (!busy && focus.current) {
      focus.current = false;
      first.current?.focus({ preventScroll: true });
    }
  }, [busy]);
  const press = async (what: "done" | "undo" | "later", until?: string) => {
    if (pressing.current) return;
    pressing.current = true;
    setBusy(true);
    const read = ++reads.current;
    try {
      const next = await api.pressReminder(bot, id, what, value.rev, until);
      if (read === reads.current) setValue(next);
      focus.current = true;
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
      void refresh();
    } finally {
      pressing.current = false;
      setBusy(false);
    }
  };
  if (value.state === "returned") return null;
  return <div className="reminder-actions" aria-live="polite">
    {value.state === "open" ? <>
      <button type="button" ref={first} className="btn" disabled={busy} onClick={() => void press("done")}>Done</button>
      <RowMore inline disabled={busy} label="Remind me later" actions={() => {
        const morning = snoozeMorning();
        return [
          { label: "In an hour", run: () => void press("later", snoozeUntil("hour")) },
          { label: morningLabel(morning.until), run: () => void press("later", morning.until) },
          { label: "In a week", run: () => void press("later", snoozeUntil("week")) },
        ];
      }} />
    </> : <>
      {value.state === "waiting"
        ? <b title={fullTime(value.until)}>Reminds you again {again(value.until)}</b>
        : <b className="reminder-label"><CheckIcon size={12} aria-hidden />Done</b>}
      <span aria-hidden>·</span><button type="button" ref={first} className="btn ghost small" disabled={busy} onClick={() => void press("undo")}>Undo</button>
    </>}
  </div>;
}
