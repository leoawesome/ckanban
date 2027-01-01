// The messages to someone else a teammate has ready (offer_message), in its own chat: the ticket's cards, each after the
// reply that offered it.
import { Fragment, type ReactNode } from "react";
import { toast } from "../../components/toast";
import type { PageChat, SendCard as Card } from "../../lib/api";
import { placeByTime } from "../chat/chatTurns";
import { Turn } from "../chat/ConvTurn";
import { SendAll, SendCard } from "../chat/SendCard";
import { placeSendCards, useHeldPlaces } from "../chat/sendCards";
import type { Listing } from "../chat/sendFiles";
import type { ChatRow } from "./chatRows";

/** A chat has no Outputs of its own: the files that go out are named on the card. */
const OUTPUTS: Listing = { files: [], state: "unsure" };
const NONE: Card[] = [];
const fail = (m: string) => { toast(m, { tone: "error" }); };

/** What stands over row `i` (`rows.length`: after them all). `whole`: nothing older than these rows is left out. */
export function useChatSends({ home, chat, cards = NONE, rows, whole, ready, running }: {
  home: string; chat: PageChat; cards?: Card[]; rows: ChatRow[]; whole: boolean; ready: boolean; running: boolean;
}): (i: number) => ReactNode {
  const held = useHeldPlaces();
  const id = `home${chat.bot}`;
  const { at, last } = placeSendCards(cards, (l) => placeByTime(l, rows.map((r) => r.at), { start: whole ? 0 : 1 }, ready), ready ? rows.length : null,
    rows.map((r) => (r.kind === "reply" ? "claude" : r.kind)), held);
  return (i) => at.get(i)?.map((c) => (
    <Turn key={c.id} start={false}>
      <SendCard slug={home} ticket={{ id, outputDir: undefined }} chat={chat.bot} card={c} running={running} outputs={OUTPUTS} onShow={(el) => el.scrollIntoView({ block: "center" })} onOpenFile={() => {}} onError={fail} />
      {c.id === last && <SendAll slug={home} ticketId={id} chat={chat.bot} cards={cards} onError={fail} />}
    </Turn>
  ));
}
