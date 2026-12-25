import { useEffect } from "react";
import { LinkIcon } from "../../components/icons";
import { tapFailed } from "../../components/tapFailed";
import { toast } from "../../components/toast";
import { useNow } from "../../hooks/useNow";
import { api } from "../../lib/api";
import { PersonStack } from "./PersonFace";
import { barText, howLong } from "./shareText";
import { openShareWindow, putShare, useShares } from "./store";

/**
 * The teal bar over every page of every board while a ticket is shared, like the one while you share your screen.
 * open: the ticket on screen. The page under it moves down by --share-bar.
 */
export function ShareBar({ phone, open, onOpen }: { phone: boolean; open: { slug: string; id: string } | null; onOpen: (slug: string, ticketId: string) => void }) {
  const { shares } = useShares();
  const on = shares.length > 0;
  useNow(on);
  useEffect(() => {
    if (!on) return;
    document.documentElement.dataset.shareBar = "";
    return () => { delete document.documentElement.dataset.shareBar; };
  }, [on]);
  if (!on) return null;
  const s = shares[0];
  const several = shares.length > 1;
  const here = !several && open?.slug === s.profile && open.id === s.ticketId;
  const people = [...new Map(shares.flatMap((x) => x.people).map((p) => [`${p.name} ${p.color}`, p])).values()];
  const quiet = !several && s.quiet && s.people.length > 0;
  const list = () => openShareWindow({ kind: "all" });
  const show = several ? list : here ? () => openShareWindow({ kind: "people", slug: s.profile, ticketId: s.ticketId }) : () => onOpen(s.profile, s.ticketId);
  const keep = async () => {
    try {
      putShare((await api.updateShare(s.profile, s.ticketId, { keep: true })).share);
      toast("Still shared. The board asks again tomorrow.", { tone: "ok" });
    } catch (e) {
      tapFailed(e, "keep sharing");
    }
  };
  return (
    <div className="share-bar" role="region" aria-label="Sharing">
      <button type="button" className="share-bar-main" onClick={show}>
        {people.length ? <PersonStack people={people} size={24} /> : <LinkIcon size={20} aria-hidden />}
        <span className="share-bar-text">{barText(shares, here, phone)}</span>
        {!several && !quiet && <span className="share-since">{howLong(s.since)}</span>}
      </button>
      {several ? <button type="button" className="btn" onClick={list}>{phone ? "See them" : shares.length === 2 ? "See both" : "See them"}</button> : <>
        {quiet ? <button type="button" className="btn" onClick={() => void keep()}>{phone ? "Keep" : "Keep sharing"}</button>
          : !phone && !here && <button type="button" className="btn" onClick={() => onOpen(s.profile, s.ticketId)}>Open ticket</button>}
        <button type="button" className="btn" aria-label="Stop sharing" onClick={() => openShareWindow({ kind: "stop", slug: s.profile, ticketId: s.ticketId })}>{phone ? "Stop" : "Stop sharing"}</button>
      </>}
    </div>
  );
}
