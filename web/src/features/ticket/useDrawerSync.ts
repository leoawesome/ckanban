import { useEffect, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { api, safeHref, subscribe, type ClaudeSession, type Ticket } from "../../lib/api";
import { recentOutputs } from "../files/outputsOnce";

/** The ticket panel's outputs count and title/description sync (moved from TicketDrawer.tsx). */
export function useDrawerSync({
  editing, setBaseBody, setBody, setLinked, setOutputCount, showNewTitle, slug, ticket, titleRef,
}: {
  editing: boolean;
  setBaseBody: Dispatch<SetStateAction<string>>;
  setBody: Dispatch<SetStateAction<string>>;
  setLinked: Dispatch<SetStateAction<ClaudeSession | null>>;
  setOutputCount: Dispatch<SetStateAction<number>>;
  /** Puts the board's title in the box, unless the user's own words stand there. */
  showNewTitle: (title: string) => void;
  slug: string;
  ticket: Ticket;
  titleRef: RefObject<HTMLInputElement & HTMLTextAreaElement>;
}) {
  const links = (ticket.links ?? []).filter((l) => safeHref(l.url));
  const loadOutputs = () => recentOutputs(slug, ticket.id).then((o) => setOutputCount(o.length)).catch(() => {});

  // Once editing starts, its fresh read and any later save own the description.
  const initialBody = useRef(true);
  useLayoutEffect(() => {
    if (editing) initialBody.current = false;
  }, [editing]);
  useEffect(() => {
    loadOutputs();
    api.ticket(slug, ticket.id).then((t) => {
      if (initialBody.current) {
        setBody(t.body);
        setBaseBody(t.body);
      }
      showNewTitle(t.title);
    }).catch(() => {});
  }, [slug, ticket.id]);

  useEffect(() => {
    if (!ticket.workdir || !ticket.sessionId) return setLinked(null);
    api.sessions(slug).then((ss) => setLinked(ss.find((s) => s.id === ticket.sessionId) ?? null)).catch(() => {});
  }, [slug, ticket.sessionId, ticket.workdir, ticket.status]);

  useEffect(() => subscribe((e) => {
    if (e.type === "ticket.updated" && e.profile === slug && e.ticket.id === ticket.id) loadOutputs();
  }), [slug, ticket.id]);

  useEffect(() => {
    if (!editing) {
      setBody(ticket.body);
      setBaseBody(ticket.body);
    }
  }, [ticket.body]);
  useEffect(() => {
    if (document.activeElement !== titleRef.current) showNewTitle(ticket.title);
  }, [ticket.title]);

  return { links };
}
