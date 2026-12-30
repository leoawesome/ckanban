// The board's news in a row as one line: how many, and the newest one. A click opens them.
import { useState, type ReactNode } from "react";
import { ChevronRightIcon, ListIcon } from "../../components/icons";
import type { PageTicket } from "../../lib/api";
import type { NamedTicket } from "./chatRows";
import { STATE_WORDS } from "./ticketWords";

export function NewsFold({ list, tickets, open: first, children }: {
  list: NamedTicket[];
  tickets: Record<string, PageTicket>;
  /** A search found one of them. */
  open: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(first);
  const last = list.at(-1)!, now = tickets[last.key];
  return <>
    <button type="button" className="chatp-news" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ListIcon size={16} aria-hidden /><b>{list.length} updates</b>
      <span>{now?.title ?? last.title}{now && `: ${STATE_WORDS[now.state].toLowerCase()}`}</span>
      <ChevronRightIcon size={14} aria-hidden />
    </button>
    {open && children}
  </>;
}
