// Routine activity lives in the title sheet. Requests stay visible above the conversation.
import { useEffect, useState } from "react";
import { NotStarted, type Huddle, type Profile, type Ticket } from "../../lib/api";
import { DoorIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import { usePhone } from "../../hooks/usePhone";
import { ticketProvider } from "../../hooks/useProviders";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { deskMate } from "../desk/desk";
import { DeskStrip } from "../desk/DeskStrip";
import { LookIn } from "../huddle/LookIn";
import { MeetingSheet } from "../huddle/MeetingSheet";
import { seatsIn } from "../huddle/meetingPeople";
import { CarrySheet, carryOn } from "./CarrySheet";
import { DeskSheet } from "./DeskSheet";
import { SignInSheet } from "./SignInSheet";
import { deskView, type DeskView } from "./deskView";
import { useDeskOptions } from "./useDeskOptions";

/** What the open chat waits for, and how to get there (Chat.tsx works it out). */
export interface ChatNeed {
  /** "2 questions for you". Not used for a meeting's answer. */
  detail: string;
  /** The button's words: "Answer", "Add keys". */
  label: string;
  /** It is on screen now: a phone needs no second button for it. */
  onScreen: boolean;
  /** The last meeting's open list: how many things it found. */
  found: number | null;
  answer: () => void;
}

type Sheet = "desk" | "carry" | "meeting" | "look" | "signin";

export function TicketDesk({ renderDetails, closeDetails, slug, profile, ticket, huddle, need, goalLabel, onGoal, model, onOpenMeeting, onStarted, onAsk, onAddMate, onError }: {
  closeDetails: () => void;
  renderDetails?: (desk: React.ReactNode) => React.ReactNode;
  slug: string; profile: Profile; ticket: Ticket;
  /** The ticket's current meeting (open or just closed). */
  huddle: Huddle | null;
  need: ChatNeed | null;
  /** What the ticket waits for when the chat can't say (another tab is open): the button and where it leads. */
  goalLabel: string | null;
  onGoal: () => void;
  model?: string | null;
  /** The whole meeting; "say": with the cursor in its message box; "form": its start form. */
  onOpenMeeting: (how: "read" | "say" | "form", template?: string) => void;
  onStarted: () => void;
  /** Put @handle in the message box ("" opens its list). */
  onAsk: (handle: string) => void;
  onAddMate?: () => void;
  onError: (m: string) => void;
}) {
  const phone = usePhone();
  const now = useNow(true);
  const saved = useSavedAvatars();
  const ai = ticketProvider(ticket, profile);
  const [sheet, selectSheet] = useState<Sheet | null>(null);
  const setSheet = (next: Sheet | null) => {
    if (next && renderDetails) closeDetails();
    selectSheet(next);
  };
  const [busy, setBusy] = useState(false);
  useEffect(() => setSheet(null), [ticket.id]);
  const d = ticket.desk;
  const rests = d?.state === "rest" || d?.state === "pick";
  // Who else could come matters while someone rests, and in the desk's sheet; nothing is asked for otherwise.
  const { options } = useDeskOptions(slug, ticket, rests || sheet === "desk");
  const open = huddle && huddle.status !== "closed" ? huddle : null;
  const inside = open ? seatsIn(open) : [];
  const far = open ? open.progress ?? { done: inside.filter((s) => s.done).length, total: inside.length } : null;
  const v: DeskView = deskView(ticket, ai, {
    phone, now, options, need: need && need.found === null ? need : null, found: need?.found ?? null,
    meeting: far && far.total > 0 ? { ...far, waitUntil: open!.waitUntil } : null,
  });
  const likely = v.likely;
  const carry = async (who: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await carryOn(slug, ticket, who);
    } catch (e) {
      if (!(e instanceof NotStarted)) onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const answer = () => { closeDetails(); (need?.answer ?? onGoal)(); };
  const answerLabel = need ? need.label : goalLabel;
  const look = () => setSheet("look");
  let actions = null, more = null;
  switch (v.act) {
    case "call":
      actions = <button type="button" className={`btn${phone ? " ghost" : ""}`} aria-label={phone ? "Call a meeting" : undefined} onClick={() => setSheet("meeting")}><DoorIcon size={phone ? 20 : 16} />{!phone && "Call a meeting"}</button>;
      break;
    case "look": actions = <button type="button" className="btn" onClick={look}><DoorIcon size={16} />Look in</button>; break;
    case "add": actions = onAddMate && <button type="button" className="btn" onClick={() => { closeDetails(); onAddMate(); }}>Add one</button>; break;
    case "signin": actions = <button type="button" className="btn primary" onClick={() => setSheet("signin")}>Sign in</button>; break;
    case "carry": actions = <button type="button" className="btn" aria-label="Let someone carry on" onClick={() => setSheet("carry")}>{phone ? "Switch" : "Let someone carry on"}</button>; break;
    case "answer": {
      const b = answerLabel && <button type="button" className="btn primary" onClick={answer}>{answerLabel}</button>;
      // A phone has the question right above the message box: the button comes only once it is scrolled away.
      if (!phone) actions = b;
      else if (need && !need.onScreen) more = b;
      break;
    }
    case "pick": {
      const else_ = <button type="button" className="btn" disabled={busy} onClick={() => setSheet("carry")}>{likely ? "Someone else" : "Pick who"}</button>;
      const go = likely && <button type="button" className="btn primary" disabled={busy} onClick={() => void carry(likely.who)}>{busy ? "Sits down…" : `Let @${likely.who} carry on`}</button>;
      if (phone) more = <>{go}{else_}</>;
      else actions = <>{else_}{go}</>;
      break;
    }
  }
  // The faces only on a computer, and only while nobody else needs the room.
  const meeting = v.act === "look" && inside.length ? inside.map((s) => ({ ...deskMate(s.handle, { ai: s.ai, saved }), state: s.done ? "done" as const : s.working ? "working" as const : "plain" as const })) : undefined;
  const visitors = (d?.visiting ?? []).map((w) => deskMate(w, { ai: ticket.guestTurns?.findLast((t) => (t.teammate || t.key) === w)?.ai, saved }));
  const urgent = rests || v.state === "needs" || v.act === "signin" || !!huddle?.forYou;
  const strip = (
    <DeskStrip mate={v.who ? deskMate(v.who, { ai, saved }) : null} state={v.state} title={v.title} sub={v.sub} edge={v.edge} visitors={visitors} meeting={meeting}
      actions={actions} more={more} warn={v.warn} onOpen={v.who ? () => setSheet("desk") : undefined} />
  );
  return (
    <>
      {renderDetails ? renderDetails(strip) : urgent && strip}
      {sheet === "desk" && v.who && (
        <DeskSheet ticket={ticket} view={v} options={options} boardAi={profile.provider} model={model} onAsk={onAsk} onCarry={() => setSheet("carry")}
          onMeeting={() => setSheet("meeting")} onLook={look} onClose={() => setSheet(null)} />
      )}
      {sheet === "carry" && <CarrySheet slug={slug} ticket={ticket} boardAi={profile.provider} onClose={() => setSheet(null)} />}
      {sheet === "meeting" && <MeetingSheet slug={slug} ticketId={ticket.id} onStarted={onStarted} onLook={look} onMore={(template) => onOpenMeeting("form", template)} onClose={() => setSheet(null)} />}
      {sheet === "look" && open && <LookIn slug={slug} huddle={open} onRead={() => onOpenMeeting("read")} onSay={() => onOpenMeeting("say")} onError={onError} onClose={() => setSheet(null)} />}
      {sheet === "signin" && <SignInSheet onClose={() => setSheet(null)} />}
    </>
  );
}
