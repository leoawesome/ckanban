// "Look in": the meeting a desk waits for, from the doorway: the question, who is in and what each one is doing. The
// whole conversation is the Huddle tab's.
import { DeletedMark } from "../../components/DeletedMark";
import { useState } from "react";
import { api, type Huddle } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { CheckIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate, type DeskState } from "../desk/desk";
import { DeskFace } from "../desk/DeskFace";
import { overPage } from "../ticket/CarrySheet";
import { clockTime } from "../usage/limitText";
import { seatsIn } from "./meetingPeople";
import { leftOutLine } from "./meetingText";

const TITLE_MAX = 90;

export function LookIn({ slug, huddle: h, onRead, onSay, onError, onClose }: {
  slug: string; huddle: Huddle; onRead: () => void; onSay: () => void; onError: (m: string) => void; onClose: () => void;
}) {
  const now = useNow(true);
  const saved = useSavedAvatars();
  const [busy, setBusy] = useState(false);
  const seats = seatsIn(h);
  const q = (h.topic ?? "").trim().split("\n")[0];
  const title = q ? (q.length > TITLE_MAX ? `${q.slice(0, TITLE_MAX - 1).trimEnd()}…` : q) : "Meeting room";
  const p = h.progress ?? { done: seats.filter((s) => s.done).length, total: seats.length };
  const sub = h.waitUntil ? `Starts at ${clockTime(h.waitUntil, now)}, when everyone can come.` : h.status === "stopped" ? `Paused, ${p.done} of ${p.total} done.` : `${q ? "Meeting room, " : ""}${p.done} of ${p.total} done. You get one list when they finish.`;
  const out = leftOutLine(h.leftOut, now);
  const go = (f: () => void) => () => { onClose(); f(); };
  const off = async () => {
    setBusy(true);
    try {
      await api.huddleAction(slug, h.id, "close");
      onClose();
    } catch (e) {
      onError((e as Error).message);
      setBusy(false);
    }
  };
  return overPage(
    <Modal title={title} subtitle={sub} className="dk-sheet" focusDialog onClose={onClose}>
      <div className="dk-sheet-body">
        {seats.map((s) => {
          const state: DeskState = s.done ? "done" : s.resting ? "resting" : s.working ? "working" : "plain";
          return (
            <div key={s.handle} className="dk-opt dk-still">
              <DeskFace mate={{ ...deskMate(s, { ai: s.ai, saved }), gone: s.gone }} state={state} />
              <span className="dk-opt-n"><b>@{s.handle}<DeletedMark on={!!s.gone} /></b>{s.doing && <small>{s.doing}</small>}</span>
              {s.done && <span className="dk-done"><CheckIcon size={14} />Done</span>}
            </div>
          );
        })}
        {out && <p className="dk-note">{out}</p>}
      </div>
      <div className="dk-foot">
        {h.waitUntil ? <button type="button" className="btn" disabled={busy} onClick={() => void off()}>Call it off</button>
          : <>
            <button type="button" className="btn" onClick={go(onRead)}>Read the whole meeting</button>
            <button type="button" className="btn" onClick={go(onSay)}>Say something</button>
          </>}
      </div>
    </Modal>,
  );
}
