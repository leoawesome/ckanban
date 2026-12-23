// "Call a meeting": one question, a squad (or teammates picked by hand), then Start. Two taps from the desk: the likely
// squad is picked already. It says who can come now, till when the others rest and about what it costs; with someone
// resting you start with those who can, or wait until all can. Spending limits and own roles stay in the Huddle tab's
// form (HuddleStart.tsx).
import { useEffect, useRef, useState } from "react";
import { api, NotStarted, type Huddle, type MeetingOptions } from "../../lib/api";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskFace, FaceStack } from "../desk/DeskFace";
import { OptionRow, RadioGroup } from "../desk/rows";
import type { HuddleSeed } from "../team/Team";
import { TOPIC_MAX } from "../team/squadText";
import { overPage } from "../ticket/CarrySheet";
import { clockTime } from "../usage/limitText";
import { HAND_MAX, groupActs, groupLine, handGroup } from "./meetingText";

const FACES = 4;
const seat = (p: { botId?: string; handle: string }) => (p.botId ? { botId: p.botId } : { preset: p.handle });

export function MeetingSheet({ slug, ticketId, onStarted, onLook, onMore, onClose }: {
  slug: string; ticketId: string;
  onStarted: (h: Huddle) => void;
  /** A meeting is on at this desk already. */
  onLook: () => void;
  /** The whole start form, in the Huddle tab, with the squad or teammates picked here and the question filled in. */
  onMore: (seed: HuddleSeed) => void;
  onClose: () => void;
}) {
  const now = useNow(true);
  const saved = useSavedAvatars();
  const [o, setO] = useState<MeetingOptions | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const going = useRef(false);
  const [question, setQuestion] = useState("");
  // A squad's name, or "" for teammates picked by hand.
  const [pick, setPick] = useState<string | null>(null);
  const [hand, setHand] = useState<string[]>([]);
  const full = (handle: string) => hand.length >= HAND_MAX && !hand.includes(handle);
  useEffect(() => {
    let live = true;
    api.meetingOptions(slug, ticketId).then((m) => {
      if (!live) return;
      setO(m);
      // The likely squad: the first one everyone can come to, else the one most can come to.
      const best = m.squads.find((s) => s.of > 0 && s.canCome === s.of) ?? [...m.squads].sort((a, b) => b.canCome - a.canCome)[0];
      setPick(best?.name ?? "");
    }, (e: Error) => live && setErr(e.message));
    return () => { live = false; };
  }, [slug, ticketId]);
  const squad = o?.squads.find((s) => s.name === pick) ?? null;
  const group = squad ?? (pick === "" && o ? handGroup(o.teammates.filter((t) => hand.includes(t.handle))) : null);
  const acts = group ? groupActs(group, now) : null;
  const start = async (wait: boolean) => {
    if (!group || going.current) return;
    going.current = true;
    setBusy(true);
    setErr(null);
    try {
      const some = group.canCome < group.of;
      const h = await api.startMeeting(slug, ticketId, {
        ...(squad ? { template: squad.name } : { roster: group.people.map(seat) }),
        ...(question.trim() ? { question: question.trim() } : {}),
        ...(wait ? { waitUntil: group.allAt! } : some ? { only: group.people.filter((p) => p.canCome).map((p) => p.handle) } : {}),
      });
      onStarted(h);
      toast(wait ? `The meeting starts at ${clockTime(group.allAt!)}, when everyone can come.` : `${group.canCome} went into the meeting room.`);
      onClose();
    } catch (e) {
      if (!(e instanceof NotStarted)) setErr((e as Error).message);
    } finally {
      going.current = false;
      setBusy(false);
    }
  };
  // What the whole form opens with; with nobody picked, the reviewer.
  const seed = (): HuddleSeed => ({
    ...(squad ? { template: squad.name } : group?.of ? { roster: group.people.map(seat) } : { preset: "reviewer" }),
    ...(question.trim() ? { question: question.trim() } : {}),
  });
  const go = (f: () => void) => () => { onClose(); f(); };
  if (o?.open) {
    return overPage(
      <Modal title="Call a meeting" className="dk-sheet" focusDialog onClose={onClose}>
        <div className="dk-sheet-body"><p className="dk-note">{o.open.waitUntil ? `A meeting starts at this desk at ${clockTime(o.open.waitUntil)}.` : "A meeting is on at this desk. One at a time."}</p></div>
        <div className="dk-foot"><button type="button" className="btn primary" onClick={go(onLook)}>Look in</button></div>
      </Modal>,
    );
  }
  return overPage(
    <Modal title="Call a meeting" className="dk-sheet" focusDialog guard={question.trim().length > 40} onClose={onClose}>
      <div className="dk-sheet-body">
        <label className="dk-field"><span>What should they answer?</span>
          <textarea rows={2} maxLength={TOPIC_MAX} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Left empty, they look at this ticket and say what's wrong" />
        </label>
        <h4 id="dk-who">Who comes in</h4>
        {!o && !err && <p className="muted">Looking who can come…</p>}
        {o && (
          <RadioGroup label="Who comes in">
            {o.squads.map((s) => (
              <OptionRow key={s.name} picked={pick === s.name} title={s.label} sub={s.unavailable ? "Unavailable. Edit this squad in Team." : s.purpose} onPick={() => setPick(s.name)}
                right={<FaceStack mates={s.people.map((p) => deskMate(p, { ai: p.ai, saved }))} size={28} max={FACES} still label={s.people.map((p) => `@${p.handle}`).join(", ")} />} />
            ))}
            {o.teammates.length > 0 && <OptionRow picked={pick === ""} title="Pick teammates" sub="One or more, yourself" onPick={() => setPick("")} right={null} />}
          </RadioGroup>
        )}
        {o && pick === "" && (
          <div className="dk-hand" role="group" aria-label="Teammates">
            {o.teammates.map((t) => (
              <label key={t.handle} className={`dk-opt dk-check${full(t.handle) ? " off" : ""}`}>
                <input type="checkbox" checked={hand.includes(t.handle)} disabled={full(t.handle)} onChange={(e) => setHand((h) => (e.target.checked ? [...h, t.handle] : h.filter((x) => x !== t.handle)))} />
                <DeskFace mate={deskMate(t, { ai: t.ai, saved })} state={t.canCome ? "plain" : "resting"} still />
                <span className="dk-opt-n"><b>@{t.handle}</b>{!t.canCome && <small>{t.restsTill ? `Rests till ${clockTime(t.restsTill, now)}` : t.why ?? "Can't come now"}</small>}</span>
              </label>
            ))}
          </div>
        )}
        {o && pick === "" && hand.length >= HAND_MAX && <p className="dk-note" role="status">{`${HAND_MAX} is the most that fit in one meeting.`}</p>}
        {group && group.of > 0 && <p className="dk-note">{group.of} seat{group.of === 1 ? "" : "s"} · {group.people.map(p => "@" + p.handle + (p.role && p.role !== p.name ? " · " + p.role : "")).join(", ")}. Each seat uses its agent’s plan.</p>}
        <button type="button" className="link-btn dk-more-form" onClick={go(() => onMore(seed()))}>Change who does what, or the spending limit</button>
      </div>
      <div className="dk-foot">
        {/* With the buttons, so it stays in sight on a phone, where the squads scroll. */}
        {group && group.of > 0 && <p className="dk-note" role="status">{groupLine(group, now)}</p>}
        {err && <p className="form-error" role="alert">{err}</p>}
        {acts?.start && <button type="button" className="btn primary" disabled={busy} onClick={() => void start(false)}>{acts.start}</button>}
        {acts?.wait && <button type="button" className={`btn${acts.start ? "" : " primary"}`} disabled={busy} onClick={() => void start(true)}>{acts.wait}</button>}
        {acts && !acts.start && !acts.wait && <button type="button" className="btn primary" disabled>{group!.of ? "Nobody can come now" : "Pick who comes in"}</button>}
      </div>
    </Modal>,
  );
}
