// One teammate's chat: who it is with, what was said, and the message box.
import { Modal } from "../../components/Modal";
import { afterBackSteps } from "../../app/backEntry";
import { Line } from "../team/TeammatePage";
import { createPortal } from "react-dom";
import { PhoneChatHeader } from "./ChatTools";
import { ChatName } from "../ticket/DeskName";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EditAppearance } from "../team/EditAppearance";
import { PenIcon, GearIcon, RefreshIcon, SearchIcon } from "../../components/icons";
import type { ChatEntry, ChatSearchHit, PageChat, PageTicket } from "../../lib/api";
import { TicketLinkContext, type TicketLinks } from "../../lib/ticketLinkContext";
import { NO_BOARD } from "../../lib/ownBoard";
import { ChatTeammate } from "../chat/ConvTurn";
import { FirstTeammate } from "../joining/FirstTeammate";
import { ChatRulesDialog } from "./ChatRulesDialog";
import { ChatSearch } from "./ChatSearch";
import { LiveChat } from "./LiveChat";
import { PastChat } from "./PastChat";
import type { AskedAt, ChatPlace } from "./place";
import { sinceFresh } from "./chatRows";
import { defaultTitle, modelWords } from "./modelWords";
import { MateFace } from "./TicketRows";
import type { ChatPageData } from "./useChatPage";
import { useNewFrom } from "./useNewFrom";
import { usePageChat } from "./usePageChat";
import type { TicketToOpen } from "./place";

export interface ChatPaneProps {
  page: ChatPageData;
  /** Null: there is no teammate yet. */
  chat: PageChat | null;
  phone: boolean;
  /** Phones: who is open, in one row above the chat. */
  top: ReactNode;
  /** A narrow window: the button for the side that isn't showing. */
  side?: ReactNode;
  /** The ticket open beside the chat. */
  ticket: ChatPlace["ticket"];
  /** Something stands over the page: the user isn't looking at the chat. */
  covered: boolean;
  onOpenTicket: (t: TicketToOpen) => void;
  /** The question this chat opens at (`ChatPlace.asks`), and `onAsked` once it stands there. */
  asks?: ChatPlace["asks"];
  onAsked: () => void;
  onAsks: (bot: string, t: TicketToOpen) => void;
  /** The message to show, where a teammate asked a saved question, and `onAskedAt` once it stands there. */
  askedAt?: AskedAt | null;
  onAskedAt?: () => void;
  /** By its permanent id (`bot`), as Team knows it; "": the Team page. */
  onOpenTeammate: (bot: string) => void;
}

const NONE: ChatEntry[] = [];

/** What the header says after the model. */
const whereWords = ({ main, homeBoard, does }: PageChat) =>
  homeBoard ? `${main ? "your main teammate, " : ""}at home on ${homeBoard.name}`
    : main ? "your main teammate, on all boards" : does || "works on all your boards";

export function PhoneTop({ children }: { children: ReactNode }) {
  const host = useContext(PhoneChatHeader);
  const row = <div className="chatp-top">{children}</div>;
  return host ? createPortal(row, host) : row;
}

export function ChatPane(props: ChatPaneProps) {
  const { chat, page, phone, onOpenTeammate } = props;
  const home = page.state?.home ?? null;
  if (chat && home) return <MateChat {...props} chat={chat} home={home} />;
  return <EmptyChat page={page} phone={phone} onOpenTeammate={onOpenTeammate} />;
}

export function EmptyChat({ page, phone, onOpenTeammate }: Pick<ChatPaneProps, "page" | "phone" | "onOpenTeammate">) {
  const home = page.state?.home;
  const [adding, setAdding] = useState(false);
  return (
    <section className="chatp-chat" aria-label="Chat">
      {phone && <PhoneTop><strong>Chat</strong></PhoneTop>}
      <div className="chatp-empty">
        <b>No teammate yet</b>
        <p>{home ? "Add a teammate first. The one your boards start with is your main teammate here, until you pick another."
          : "Add your first teammate and tell it here what you want done. You don't need a board for that."}</p>
        <button type="button" className="btn primary" onClick={() => (home ? onOpenTeammate("") : setAdding(true))}>{home ? "Open Team" : "Add a teammate"}</button>
      </div>
      {adding && <FirstTeammate slug={NO_BOARD} forChat onMade={page.reload} onStarted={() => {}} onClose={() => setAdding(false)} />}
    </section>
  );
}

function MateChat({ page, chat, home, phone, top, side, ticket, covered, onOpenTicket, asks, onAsked, onAsks, askedAt, onAskedAt, onOpenTeammate }: ChatPaneProps & { chat: PageChat; home: string }) {
  const data = usePageChat(chat.bot, home);
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const head = header.current;
    const button = head?.querySelector(".chatp-other");
    const name = head?.querySelector(".chatp-edit-label > span");
    if (!head || !button || !name) return;
    // Measure with the word in place, even when widening a previously compact column.
    const fit = () => {
      button.removeAttribute("data-compact");
      if (name.scrollWidth > name.clientWidth) button.setAttribute("data-compact", "");
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(head);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [phone, chat.label, side]);
  // Kept here, so the "New" line is still there after a look at a found message.
  const newFrom = useNewFrom(chat);
  const [dialog, setDialog] = useState<"menu" | "edit" | "search" | "rules" | null>(null);
  const [hit, setHit] = useState<ChatSearchHit | null>(null);
  // The question stands in the chat as it goes on.
  useEffect(() => { if (asks) setHit(null); }, [asks]);
  /** Marked in the chat as it goes on. */
  const [spot, setSpot] = useState<{ uuid: string; form?: boolean } | null>(null);
  useEffect(() => {
    if (!askedAt || askedAt.bot !== chat.bot || !(data.view || data.failed)) return;
    const { hit: at } = askedAt;
    onAskedAt?.();
    // Among the newest messages the box stays under it; further up, or before a fresh start, it opens like a search's hit.
    const near = !at || sinceFresh(data.view?.entries ?? NONE, false).shown.some((e) => e.uuid === at.uuid);
    setHit(near ? null : at);
    setSpot(near && at ? { uuid: at.uuid, form: askedAt.form } : null);
  }, [askedAt, data.view, data.failed]);
  const current = ticket && !phone ? `${ticket.board}/${ticket.id}` : null;
  // A ticket named in a message opens as its rows do. The value stays the same while the page redraws, so the messages don't.
  const all = useContext(TicketLinkContext);
  const openTicket = useRef(onOpenTicket);
  openTicket.current = onOpenTicket;
  const links = useMemo<TicketLinks | null>(() => all && { ...all, open: (id, board) => openTicket.current({ board, id }), names: true }, [all]);
  const change = () => setDialog("rules");
  const freshen = useRef(() => {});
  const model = modelWords(chat.runsOn);
  const edit = () => setDialog("edit");
  const settings = `${chat.label}'s settings`;
  const choose = (run: () => void) => {
    setDialog(null);
    afterBackSteps(run);
  };
  const actions = (
    <>
      <button type="button" className="icon-btn" aria-label="Search older messages" title="Search older messages" onClick={() => setDialog("search")}><SearchIcon size={16} aria-hidden /></button>
      {!hit && <button type="button" className="icon-btn" aria-label="Start fresh" title="Start fresh" onClick={() => freshen.current()}><RefreshIcon size={16} aria-hidden /></button>}
    </>
  );
  return (
    <section className="chatp-chat" aria-label={`Chat with ${chat.label}`}>
      <ChatTeammate.Provider value={{ handle: chat.bot, name: chat.label }}>
        {phone ? (
          <PhoneTop>{top}
            <button type="button" className="icon-btn" aria-label="Chat settings" aria-haspopup="dialog" aria-expanded={dialog === "menu"} onClick={() => setDialog("menu")}><GearIcon size={20} aria-hidden /></button>
          </PhoneTop>
        ) : (
          <header ref={header} className="chatp-head chatp-who">
            <div className="chatp-who-text">
              <h2><button type="button" className="chatp-edit" onClick={edit} title="Edit name and face" aria-label={`Edit name and face for ${chat.label}`}>
                <MateFace who={chat.bot} size={32} />
                <span>
                  <span className="chatp-edit-label"><span>{chat.label}</span><PenIcon size={14} /></span>
                  <small>{model && <><b title={defaultTitle(chat.runsOn)}>{model}</b> · </>}{whereWords(chat)}</small>
                </span>
              </button></h2>
            </div>
            {side}
            {actions}
            <button type="button" className="icon-btn" title={settings} aria-label={settings} onClick={() => onOpenTeammate(chat.bot)}><GearIcon size={16} aria-hidden /></button>
          </header>
        )}
        <ChatName.Provider value={chat.label}><TicketLinkContext.Provider value={links}><div className="chatp-body">
          {hit ? <PastChat key={hit.uuid} chat={chat} home={home} hit={hit} newer={data.view?.entries ?? NONE} current={current} onOpenTicket={onOpenTicket} onAsks={onAsks} onChange={change} onNewest={() => setHit(null)} />
            : <LiveChat chat={chat} home={home} data={data} newFrom={newFrom} phone={phone} covered={covered} current={current} onOpenTicket={onOpenTicket} asks={asks} onAsked={onAsked} onAsks={onAsks} onChange={change} freshen={freshen} spot={spot} onSpotEnd={() => setSpot(null)} />}
        </div></TicketLinkContext.Provider></ChatName.Provider>
      </ChatTeammate.Provider>
      {dialog === "menu" && <Modal title={chat.label} className="tp-sheet" focusDialog onClose={() => setDialog(null)}>
        <Line lead={<SearchIcon size={20} aria-hidden />} title="Search messages" sub="Find something from this chat" onClick={() => setDialog("search")} />
        {!hit && <Line lead={<RefreshIcon size={20} aria-hidden />} title="Start fresh" sub="New conversation; you can undo it" onClick={() => choose(freshen.current)} />}
        <Line lead={<GearIcon size={20} aria-hidden />} title={settings} sub="Name, face, memory, main teammate" onClick={() => choose(() => onOpenTeammate(chat.bot))} />
      </Modal>}
      {dialog === "edit" && <EditAppearance key={chat.bot} slug={home} id={chat.bot} onSaved={page.reload} onClose={() => setDialog(null)} />}
      {dialog === "search" && <ChatSearch chat={chat} onClose={() => setDialog(null)} onPick={(h) => { setDialog(null); setHit(h); }} />}
      {dialog === "rules" && <ChatRulesDialog chat={chat} onClose={() => setDialog(null)} />}
    </section>
  );
}
