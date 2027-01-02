// The Chat page: the user talks to one main teammate for all boards, and opens and answers every ticket beside the
// chat. Computers: teammates, chat, tickets. Phones: the list, then a chat.
// The server's side is contracts/api.md, "Chat page". This file only puts the parts in place.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RAIL_W } from "../../app/panelState";
import { afterBackSteps, useBackEntry } from "../../app/backEntry";
import { TeamIcon, TicketIcon } from "../../components/icons";
import { LoadState } from "../../components/formParts";
import { api, type ChatPageState, type PageQuestion } from "../../lib/api";
import type { ChatTools } from "./ChatTools";
import { ChatPane, EmptyChat } from "./ChatPane";
import { BrowserPane } from "./BrowserPane";
import { ColumnEdges } from "./ColumnEdges";
import { FileLinksProvider, type FilePane, type OpenFile } from "../files/FileViewer";
import { placeForPages } from "../webview/openInApp";
import type { AskedAt, ChatPlace, TicketToOpen } from "./place";
import { othersNews, PhoneIdentity, TeammateList } from "./TeammateList";
import { TicketsLine } from "./TicketsLine";
import { useHomeView } from "./homeView";
import { MatesContext } from "./ticketWords";
import { TicketsSide } from "./TicketsSide";
import { keyOf, useAllTickets } from "./useAllTickets";
import type { ChatPageData } from "./useChatPage";
import { OpenPageContext, type OpenPage } from "./ReplyCards";
import { QuestionsContext, useQuestions } from "./useQuestions";
import { tapFailed } from "../../components/tapFailed";
import { watchScrolling } from "../../lib/scrollLine";

/** Both sides and the chat, in a window of 1280px beside the icon column. Narrower, one side shows at a time. */
const WIDE = 1280 - RAIL_W;

/** Whether the page has room for three columns. */
function useWide() {
  const ref = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(() => window.innerWidth - RAIL_W >= WIDE);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => { if (el.clientWidth) setWide(el.clientWidth >= WIDE); };
    measure();
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return { ref, wide };
}

export function ChatPage({ page, phone, tools, onMates, web, onWeb, onDirty, covered, place, onPlace, onOpenTicket, onOpenTeammate, onOpenPage }: {
  page: ChatPageData;
  phone: boolean;
  /** Plan use and ⋯: a computer has no top bar here. */
  tools?: ChatTools;
  /** The teammates, with `tools` under them, came on screen or left it: without them the icon column has the tools. */
  onMates?: (shown: boolean) => void;
  /** The browser stands beside the chat: the teammates and tickets step aside, as they are. Never on a phone (App.tsx). */
  web: boolean;
  /** Text of an open file isn't saved: the app asks before another page takes this one's place. */
  onDirty?: (dirty: boolean) => void;
  onWeb: (on: boolean) => void;
  /** A ticket is open over the page: the user isn't looking at the chat. */
  covered: boolean;
  place: ChatPlace;
  onPlace: (p: ChatPlace) => void;
  /** Opens a ticket as everywhere else: on a phone. */
  onOpenTicket: (board: string, id: string, asked?: boolean) => void;
  /** The teammate's own page under Team, by its permanent id (`bot`), as Team knows it; "": Team itself. */
  onOpenTeammate: (bot: string) => void;
  /** What a card in the chat made or wants to change first, on the card's own board. */
  onOpenPage?: OpenPage;
}) {
  const { state } = page;
  return state ? <Page {...{ page, state, phone, tools, onMates, web, onWeb, onDirty, covered, place, onPlace, onOpenTicket, onOpenTeammate, onOpenPage }} /> : <LoadState error={null} rows={6} onRetry={page.reload} />;
}

function Page({ page, state, phone, tools, onMates, web, onWeb, onDirty, covered, place, onPlace, onOpenTicket, onOpenTeammate, onOpenPage }: Parameters<typeof ChatPage>[0] & { state: ChatPageState }) {
  const all = useAllTickets();
  const saved = useQuestions();
  /** A question's title was pressed: its chat opens where it was asked. */
  const [askedAt, setAskedAt] = useState<AskedAt | null>(null);
  const toQuestion = useRef((_: string) => {});
  toQuestion.current = (bot) => onPlace({ bot, ticket: place.ticket });
  const show = useCallback((q: PageQuestion) => {
    api.questionPlace(q.id).then(({ bot, uuid, before }) => {
      setAskedAt({ bot, hit: uuid && before ? { uuid, before, at: q.at, kind: "reply", text: q.question } : null, form: !!q.form });
      toQuestion.current(bot);
    }, (e) => tapFailed(e, "show", q.title));
  }, []);
  const questions = useMemo(() => ({ ...saved, show }), [saved, show]);
  useEffect(watchScrolling, []);
  const { ref, wide } = useWide();
  /** The one side a narrow window shows. */
  const [side, setSide] = useState<"mates" | "tickets">("tickets");
  const beside = !!place.ticket && !phone;
  // Back closes the ticket beside the chat before it leaves the page. `keep`: a ticket opened over the page keeps it.
  useBackEntry(beside, () => onPlace({ ...place, ticket: null }), { keep: true });
  useEffect(() => { if (beside) setSide("tickets"); }, [place.ticket]);
  // An address with a ticket on a phone, or a window that became one: the ticket opens over the chat, as from a row.
  useEffect(() => {
    if (!phone || !place.ticket) return;
    const { board, id } = place.ticket;
    onPlace({ ...place, ticket: null });
    afterBackSteps(() => onOpenTicket(board, id));
  }, [phone, place.ticket]);
  // Without a teammate in the address the main one shows, and stays when another becomes main meanwhile (in another window).
  const first = useRef<string | null>(null);
  const showing = place.bot ?? (phone ? null : first.current);
  const chat = state.chats.find((c) => c.bot === showing) ?? (phone ? null : state.chats[0] ?? null);
  const view = useHomeView(chat, state.chats);
  first.current = place.bot === null ? chat?.bot ?? null : null;
  // Its teammate was taken off the list or deleted: the address says so too.
  const lost = place.bot !== null && chat?.bot !== place.bot;
  useEffect(() => { if (lost) onPlace({ ...place, bot: null }); }, [lost]);
  const [asked, setAsked] = useState<{ key: string } | null>(null);
  // A file from a chat stands where the browser does, one at a time.
  const [file, setFile] = useState(false);
  const openFile = useRef<OpenFile | null>(null);
  /** Closes the file, if one is open, after asking about text that isn't saved. */
  const afterFile = (go: () => void, stays?: () => void) =>
    openFile.current ? openFile.current.leave(() => { openFile.current?.close(); go(); }, stays) : go();
  /** The address of a link the browser starts at; `n`: another link while it is open. */
  const [webAt, setWebAt] = useState<{ url: string; n: number } | null>(null);
  const openLink = useRef((_: string) => {});
  openLink.current = (url) => afterFile(() => {
    setWebAt((p) => ({ url, n: (p?.n ?? 0) + 1 }));
    onWeb(true);
  });
  useEffect(() => (phone ? undefined : placeForPages((url) => openLink.current(url))), [phone]);
  useEffect(() => {
    if (!web) return setWebAt(null);
    // The browser's own button, with a file open: text that isn't saved keeps the file.
    afterFile(() => {}, () => onWeb(false));
  }, [web]);
  /** A ticket from a line of the chat or the list: beside the chat, on a phone as today. */
  const open = (t: TicketToOpen) => {
    if (phone) return onOpenTicket(t.board, t.id, t.asked);
    afterFile(() => {
      if (web) onWeb(false);
      setAsked(t.asked ? { key: keyOf(t) } : null);
      setSide("tickets");
      onPlace({ ...place, ticket: { board: t.board, id: t.id } });
    });
  };
  /** Another teammate's chat, at the question of a ticket. Open beside the chat, the ticket would take its question along. */
  const toAsks = (bot: string, { board, id }: TicketToOpen) =>
    onPlace({ bot, ticket: place.ticket && keyOf(place.ticket) === keyOf({ board, id }) ? null : place.ticket, asks: { board, id } });
  /** The browser has the whole window. */
  const [webFull, setWebFull] = useState(false);
  /** In its place: no room for both, or the whole window. */
  const hidden = (web && (!wide || webFull)) || (file && (phone || !wide));
  const matesShown = !phone && (wide || side === "mates") && !web && !file;
  useLayoutEffect(() => {
    onMates?.(matesShown);
    return () => onMates?.(false);
  }, [matesShown]);
  const pane: FilePane = { over: phone || !wide, who: chat?.label ?? "Your teammate", running: !!chat?.running, onShown: setFile };
  const mates = { page, chat, tickets: all.tickets, onPick: (bot: string) => onPlace({ bot, ticket: place.ticket }) };
  const list = <TeammateList {...mates}
    foot={matesShown && tools && <>{tools.note && <div className="chatp-note">{tools.note}</div>}<div className="chatp-foot">{tools.row}</div></>} />;
  const tickets = !phone && (wide || side === "tickets");
  const elsewhere = othersNews(state.chats, chat);
  const sideLabel = tickets ? "Teammates" : view && !view.all ? "Tickets" : "All tickets";
  const other = !phone && !wide && (
    <button type="button" className="btn chatp-other" title={sideLabel} aria-label={tickets && elsewhere.words ? `Teammates${elsewhere.words}` : undefined} onClick={() => setSide(tickets ? "mates" : "tickets")}>
      {tickets ? <TeamIcon size={16} aria-hidden /> : <TicketIcon size={16} aria-hidden />}
      <span className="chatp-side-label">{sideLabel}</span>{tickets && elsewhere.mark}
    </button>
  );
  const top = phone && chat && <PhoneIdentity chat={chat} page={page} back={() => onPlace({ bot: null, ticket: null })} />;
  const conversation = phone && !chat
    ? state.chats.length ? <TeammateList {...mates} phone /> : <EmptyChat page={page} phone onOpenTeammate={onOpenTeammate} />
    : <ChatPane key={chat?.bot ?? ""} page={page} chat={chat} phone={phone} top={top} side={other} ticket={place.ticket} covered={covered || hidden}
    onOpenTicket={open} asks={place.asks} onAsked={() => onPlace({ ...place, asks: undefined })} onAsks={toAsks} askedAt={askedAt} onAskedAt={() => setAskedAt(null)} onOpenTeammate={onOpenTeammate} />;
  return (
    <MatesContext.Provider value={state.chats}><OpenPageContext.Provider value={onOpenPage}><QuestionsContext.Provider value={questions}><div ref={ref} className={`chatp${phone ? "" : wide ? " wide" : ` narrow side-${side}`}${web || (file && !phone) ? " web" : ""}`}>
      <FileLinksProvider slug={chat?.homeBoard?.slug ?? state.home ?? ""} back={phone ? "Chat" : undefined} pane={pane} fileRef={openFile} onDirty={onDirty} onOpen={() => { if (web) onWeb(false); }}>
      {!phone && (wide || side === "mates") && list}
      <TicketsLine phone={phone} all={all} view={view} covered={covered} onOpen={open}>{conversation}</TicketsLine>
      {!phone && <TicketsSide all={all} view={view} ticket={place.ticket} asked={asked} away={!tickets} onOpen={open} onBack={() => onPlace({ ...place, ticket: null })} />}
      {!phone && !web && !file && <ColumnEdges page={ref} only={wide ? null : side} />}
      {web && !phone && <BrowserPane full={webFull} onFull={setWebFull} start={webAt} onClose={() => onWeb(false)} />}
      {!wide && !matesShown && tools?.note && <div className="chatp-note">{tools.note}</div>}
      </FileLinksProvider>
    </div></QuestionsContext.Provider></OpenPageContext.Provider></MatesContext.Provider>
  );
}
