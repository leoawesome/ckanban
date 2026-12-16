// A huddle summary that compares a reviewer with its twin: the server's fixed headings ("### Both found: @a and @b",
// "### Only @a") become groups with the faces of who found them, "Both found" first as the summary writer orders
// them. A summary without those headings renders as plain Markdown, exactly as before. Parsing: twinText.ts.
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { api, type HuddleParticipant } from "../../lib/api";
import { Markdown } from "../chat/Transcript";
import { FaceWithAi } from "../avatar/AiBadge";
import { useAvatar } from "../avatar/AvatarFace";
import { seatAi } from "./runningSeatText";
import { aiFromTwinHandle, bothFoundParts, isNone, partLabel } from "./twinText";

/** A face for a handle: its seat when known (look + AI badge), else its look with the AI its twin name says. */
export function SummaryFace({ handle, p, size = 28 }: { handle: string; p?: HuddleParticipant | null; size?: number }) {
  const look = useAvatar(p ?? handle);
  const ai = p ? seatAi(p) : aiFromTwinHandle(handle);
  return <FaceWithAi look={look} ai={ai} size={size} />;
}

export function SummaryMarkdown({ text, handles, people }: { text: string; handles?: string[]; people?: HuddleParticipant[] | null }) {
  const parts = bothFoundParts(text);
  if (!parts) return <Markdown text={text} handles={handles} />;
  const seat = (h: string) => people?.find((x) => x.handle === h) ?? null;
  const out: ReactNode[] = [];
  let group: ReactNode[] = [];
  const close = (k: number) => {
    if (group.length) out.push(<div key={`g${k}`} className="hd-bf" role="group" aria-label="Who found what">{group}</div>);
    group = [];
  };
  parts.forEach((part, i) => {
    if (part.kind === "md") {
      close(i);
      out.push(<Fragment key={i}><Markdown text={part.text} handles={handles} /></Fragment>);
      return;
    }
    const label = partLabel(part);
    group.push(
      <section key={i} className={`hd-bf-part ${part.kind}`} aria-label={part.kind === "both" ? `Both found: @${part.who.join(" and @")}` : label}>
        <div className="hd-bf-head">
          <span className="hd-bf-faces" aria-hidden>{part.who.map((h) => <SummaryFace key={h} handle={h} p={seat(h)} />)}</span>
          <span className={`hd-bf-chip ${part.kind}`}>{label}</span>
          {part.kind === "both" && <span className="hd-bf-who muted small">@{part.who[0]} and @{part.who[1]}</span>}
        </div>
        {isNone(part.text) ? <p className="hd-bf-none muted small">None</p> : <div className="hd-bf-body"><Markdown text={part.text} handles={handles} /></div>}
      </section>,
    );
  });
  close(parts.length);
  return <div className="hd-bf-summary">{out}</div>;
}

/** "huddles/<hid>/summary.md" in a ticket's outputs: the huddle id, else null. */
export const summaryHuddleId = (name: string | null | undefined): string | null => name?.match(/(?:^|\/)huddles\/([^/]+)\/summary\.md$/)?.[1] ?? null;

/** The seats of a huddle (for the faces on a summary file); null while loading or when it can't be read. */
export function useHuddlePeople(slug: string, hid: string | null): HuddleParticipant[] | null {
  const [people, setPeople] = useState<HuddleParticipant[] | null>(null);
  useEffect(() => {
    setPeople(null);
    if (!hid) return;
    let on = true;
    api.huddle(slug, hid, { limit: 1 }).then((r) => on && setPeople(r.huddle.participants), () => {});
    return () => { on = false; };
  }, [slug, hid]);
  return people;
}

/** A Markdown file in Outputs: a huddle's summary with twin headings gets the groups and faces, the rest plain. */
export function OutputMarkdown({ slug, name, text }: { slug: string; name: string; text: string }) {
  const hid = summaryHuddleId(name);
  const twins = !!hid && bothFoundParts(text) !== null;
  const people = useHuddlePeople(slug, twins ? hid : null);
  return twins ? <SummaryMarkdown text={text} people={people} /> : <Markdown text={text} />;
}
