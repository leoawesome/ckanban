import { useState, type ReactNode } from "react";
import { afterBackSteps } from "../../app/backEntry";
import { ChevronDownIcon, PlusIcon, StarIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { api, type PageChat, type PageTicket } from "../../lib/api";
import { fullTime, plainPreview, sentTime } from "../../lib/time";
import { BotEditor } from "../team/BotProfile";
import { oneLine } from "./chatRows";
import { modelWords } from "./modelWords";
import { MateFace } from "./TicketRows";
import { countGroups, needsText } from "./ticketWords";
import type { ChatPageData } from "./useChatPage";
import { useSteady } from "./useSteady";

/** The last thing said, in one line; nothing yet: what the teammate does. The board's own line names its ticket, so it says what happened with it. */
export function lastText({ last, does }: PageChat): string {
  if (!last) return does || "No messages yet";
  if (last.from === "you") return `You: ${plainPreview(last.text)}`;
  if (last.from === "teammate") return oneLine(last.text);
  const t = last.text;
  switch (last.what) {
    case "asks": return `Needs you: ${t}`;
    case "ready": return `Ready to check: ${t}`;
    case "stuck": return `Stuck: ${t}`;
    case "done": return `Done: ${t}`;
    case "reminder": return `Reminder: ${t}`;
    default: return t;
  }
}

/** Today the time, another day only the day: the column is narrow. */
const when = (at: string) => sentTime(at).text.split(",")[0];

interface Mates {
  page: ChatPageData;
  /** The chat showing. */
  chat: PageChat | null;
  /** For "1 needs you" and "2 working": the tickets this chat handed out (`by`). */
  tickets: PageTicket[] | null;
  onPick: (bot: string) => void;
}

const count = (n: number) => n > 99 ? "99+" : n;

/** Every teammate: name and model, then what was said last. `still`: the order stays as long as the list shows. */
function MateRows({ page, chat, tickets, onPick, still }: Mates & { still?: boolean }) {
  const { list, hold } = useSteady(page.state?.chats ?? [], still);
  return (
    <div className="chatp-mates-list" {...hold}>
      {list.map((c) => {
        const n = tickets ? countGroups(tickets, c.bot) : null;
        const state = n?.needs ? { cls: "needs", text: needsText(n.needs) } : n?.working ? { cls: "working", text: `${n.working} working` } : null;
        const quiet = !c.last && !c.running;
        const model = modelWords(c.runsOn);
        return (
          <button key={c.bot} type="button" className={`chatp-mate${quiet ? " quiet" : ""}`} aria-current={c.bot === chat?.bot ? "true" : undefined} onClick={() => onPick(c.bot)}>
            <span className="chatp-mate-face"><MateFace who={c.bot} size={quiet ? 32 : 40} /></span>
            <span className="chatp-mate-text">
              <span className="chatp-mate-line">
                <b>{c.label}</b>
                {c.main && <span className="chatp-main" title="Your main teammate"><StarIcon size={12} aria-hidden /><span className="sr-only">, your main teammate</span></span>}
                {model && <span className="chatp-model"><span className="sr-only">, on </span>{model}</span>}
                {c.last && <time dateTime={c.last.at} title={fullTime(c.last.at)}>{when(c.last.at)}</time>}
              </span>
              <span className="chatp-mate-line">
                <small>{c.running ? "Writing…" : lastText(c)}</small>
                {state && <i className={state.cls}>{state.text}</i>}
                {c.fresh > 0 && <><span className="chatp-fresh" aria-hidden>{count(c.fresh)}</span><span className="sr-only">, {c.fresh} new</span></>}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The + : a new teammate at once. The user then tells it its job in its chat, which opens. */
function NewTeammate({ page, onMade, onClose }: { page: ChatPageData; onMade: (bot: string) => void; onClose: () => void }) {
  const made = async (bot: string) => {
    try {
      page.put(await api.chatPage());
      onClose();
      afterBackSteps(() => onMade(bot));
    } catch (e) {
      // It is made; the list has it as soon as the board answers again.
      toast((e as Error).message, { tone: "error" });
      onClose();
    }
  };
  return <BotEditor slug={page.state!.home!} ais={null} onClose={onClose} saved={(id) => void made(id)} />;
}

/** Computers: the left column. */
export function TeammateList({ foot, ...mates }: Mates & { /** What stands under the list. */ foot?: ReactNode }) {
  const [making, setMaking] = useState(false);
  return (
    <nav className="chatp-mates" aria-label="Teammates">
      <header className="chatp-head">
        <h2>Teammates</h2>
        {mates.page.state?.home && <button type="button" className="icon-btn" aria-label="New teammate" title="New teammate" onClick={() => setMaking(true)}><PlusIcon size={16} /></button>}
      </header>
      <MateRows {...mates} />
      {foot}
      {making && <NewTeammate page={mates.page} onMade={mates.onPick} onClose={() => setMaking(false)} />}
    </nav>
  );
}

/** Phones: who is open, with its model and how much news the others have. A tap opens all teammates as a sheet. */
export function TeammateButton(mates: Mates) {
  const [shown, setShown] = useState<"list" | "new" | null>(null);
  const { page, chat } = mates;
  if (!chat) return null;
  const close = () => setShown(null);
  const news = (page.state?.chats ?? []).reduce((n, c) => c.bot === chat.bot ? n : n + c.fresh, 0);
  const model = modelWords(chat.runsOn);
  return (
    <>
      <button type="button" className="chatp-open" aria-haspopup="dialog" onClick={() => setShown("list")}
        aria-label={`Teammates. Open: ${[chat.label, model].filter(Boolean).join(", ")}${news ? `. ${news} new from others` : ""}`}>
        <MateFace who={chat.bot} size={40} />
        <span className="chatp-open-text">
          <span className="chatp-open-name"><b>{chat.label}</b><ChevronDownIcon size={14} aria-hidden />{news > 0 && <span className="chatp-fresh">{count(news)}</span>}</span>
          {model && <small>{model}</small>}
        </span>
      </button>
      {shown === "list" && (
        <Modal title="Teammates" onClose={close} focusDialog className="chatp-sheet"
          beforeClose={<button type="button" className="btn ghost chatp-new" aria-label="New teammate" onClick={() => setShown("new")}><PlusIcon size={16} aria-hidden /> New</button>}>
          <MateRows {...mates} still onPick={(bot) => { close(); afterBackSteps(() => mates.onPick(bot)); }} />
        </Modal>
      )}
      {shown === "new" && <NewTeammate page={page} onMade={mates.onPick} onClose={close} />}
    </>
  );
}
