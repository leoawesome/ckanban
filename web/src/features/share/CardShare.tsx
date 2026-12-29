// What a shared ticket's board card adds: the strip on top, the message that waits, and its button.
import { Fragment, useEffect, useRef } from "react";
import { LinkIcon } from "../../components/icons";
import { useNow } from "../../hooks/useNow";
import type { ShareMessage, ShareView } from "../../lib/api";
import { photosInWords } from "../../lib/attachText";
import { PersonStack } from "./PersonFace";
import { WhyWaits } from "./PersonMessage";
import { filesText, howLong, sendWords, sendableHere, shortList } from "./shareText";
import { noteCardSeen, openShareWindow } from "./store";
import { useShareActions } from "./useShareActions";

const still = (e: { stopPropagation: () => void }) => e.stopPropagation();

export function ShareStrip({ share: s }: { share: ShareView }) {
  const box = useRef<HTMLDivElement>(null);
  useNow();
  // The banner about a waiting message stays away while its card is on screen.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((all) => noteCardSeen(s.id, all.at(-1)!.isIntersecting));
    io.observe(el);
    return () => { io.disconnect(); noteCardSeen(s.id, false); };
  }, [s.id]);
  return (
    <div ref={box} className="share-strip">
      {s.people.length ? <PersonStack people={s.people} size={20} /> : <LinkIcon size={16} aria-hidden />}
      <span className="share-bar-text">{s.people.length ? `Shared with ${shortList(s.people.map((p) => p.name))}` : "Link is open"}</span>
      <span className="share-since">{howLong(s.since)}</span>
      <button type="button" className="btn" aria-label="Stop sharing" onPointerDown={still} onMouseDown={still} onTouchStart={still} onKeyDown={still}
        onClick={(e) => { e.stopPropagation(); openShareWindow({ kind: "stop", slug: s.profile, ticketId: s.ticketId }); }}>Stop</button>
    </div>
  );
}

/** The waiting messages in full where they can be sent from here, else who waits. */
export function WaitingLines({ waiting, id }: { waiting: readonly ShareMessage[]; id?: string }) {
  const here = sendableHere(waiting);
  const shown = here ?? waiting.slice(0, 1);
  const more = waiting.length - shown.length;
  return (
    <div className={`card-person${here ? "" : " cut"}`} id={id}>
      {shown.map((m) => <Fragment key={m.id}><p><b>{m.name}:</b> {[photosInWords(m.text), filesText(m.files.length)].filter(Boolean).join(" · ")}</p><WhyWaits m={m} /></Fragment>)}
      {more > 0 && <p className="muted">and {more} more</p>}
    </div>
  );
}

/** Send, when everything that waits is on the card; else Open, to read it first. */
export function WaitingButton({ share: s, ai, onOpen }: { share: ShareView; ai: string; onOpen: () => void }) {
  const { busy, send } = useShareActions(s.profile, s.ticketId, ai);
  const here = sendableHere(s.waiting);
  return (
    <button type="button" className="btn small primary card-act" disabled={busy} onPointerDown={still} onKeyDown={still}
      onClick={(e) => { e.stopPropagation(); if (here) void send(here, "card"); else onOpen(); }}>
      {here ? sendWords(here.length, ai) : "Open"}
    </button>
  );
}
