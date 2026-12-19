// The avatar editor: a list of bots (Claude, You, every teammate) and the chosen bot's detail: a big live preview with
// the moods to try, Claude's name, the animal and the tile colour. Each pick saves at once for every board (no Save
// button); a failed save says so and puts the saved choice back. Desktop: the list on the left, the detail on the
// right. Phone: the list, then the detail with "‹ All faces".
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { api } from "../../lib/api";
import { ANIMALS, tileLabel } from "./animals";
import { AvatarFace, resetAvatar, saveAvatar, saveBotName, useSavedAvatars } from "./AvatarFace";
import { providerInfo, useProviders } from "../../hooks/useProviders";
import { PROVIDERS } from "../../lib/models";
import { editorPeople, lookLine, pickAnimal, sameLook, type AvatarPerson } from "./avatarEditorText";
import {
  aiAnimals, AVATAR_ANIMALS, AVATAR_MOODS, AVATAR_TILES, avatarFor, avatarKey, BOT_NAMES, botName, cleanBotName, defaultAvatar, isNamedBot, MAX_CLAUDE_NAME,
  usedByText, type AvatarLook, type FaceMood, type NamedBot, type SavedAvatars,
} from "./avatarLook";

export type { AvatarPerson } from "./avatarEditorText";

/**
 * The one way to open the editor (Team page, or a tap on Claude's face in a chat): `initial` is picked; `people` adds
 * anyone the list wouldn't have. AvatarEditorHost, mounted once in App, shows it above every page and panel.
 */
let opened: { initial: string; people?: AvatarPerson[] } | null = null;
const openListeners = new Set<() => void>();
const setOpened = (next: typeof opened) => { opened = next; openListeners.forEach((l) => l()); };
export function openAvatarEditor(initial: string, people?: AvatarPerson[]) { setOpened({ initial, people }); }
export function closeAvatarEditor() { setOpened(null); }
const subscribeOpened = (l: () => void) => { openListeners.add(l); return () => { openListeners.delete(l); }; };

/** `slug`: the open board, whose teammates the list shows (the built-ins until they load, or without a board). */
export function AvatarEditorHost({ slug }: { slug?: string | null }) {
  const open = useSyncExternalStore(subscribeOpened, () => opened);
  if (!open) return null;
  return <AvatarEditor slug={slug ?? null} initial={open.initial} extra={open.people ?? []} onClose={closeAvatarEditor} />;
}

const MOOD_LABELS: Record<FaceMood, string> = { idle: "Idle", thinking: "Thinking", working: "Working", waiting: "Waiting", done: "Done", failed: "Failed", paused: "Paused" };
/** The moods to try on the preview: every mood, then paused. */
const TRY_MOODS: FaceMood[] = [...AVATAR_MOODS, "paused"];
/** How long the name waits after the last key before it saves. */
const NAME_SAVE_MS = 600;

/** Whether a bot has its own animal or tile saved (Claude's entry may hold only a name). */
const hasSavedLook = (saved: SavedAvatars, who: string) => {
  const e = saved[avatarKey(who)];
  return !!e && typeof e === "object" && ("animal" in e || "tile" in e);
};

const failed = (e: unknown) => toast(`Couldn't save the avatar: ${(e as Error)?.message || "the board didn't answer"}. The saved one is back.`, { tone: "error" });

/** Team Edit stages changes in its own draft. Only that form can submit a checked face. */
type FaceDraft = { look: AvatarLook; unavailable: string | null; stacked: boolean; pick: (look: AvatarLook | null) => void };

export function AvatarEditor({ slug, initial, extra, onClose, draft }: { draft?: FaceDraft; slug: string | null; initial: string; extra: AvatarPerson[]; onClose: () => void }) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const savedName = botName(saved, "claude");
  // Each other AI (Codex, Gemini, Grok) is listed once it is installed here, or once the user gave it a look or a name.
  const providers = useProviders();
  const bots = PROVIDERS.filter((id) => id !== "claude" && (!!providerInfo(providers, id)?.installed || Object.prototype.hasOwnProperty.call(saved, id)))
    .map((id) => ({ who: id, label: botName(saved, id) }));
  const [teammates, setTeammates] = useState<{ name: string; role?: string }[] | null>(null);
  useEffect(() => {
    if (!slug) return;
    let live = true;
    api.huddlePresets(slug).then((list) => { if (live) setTeammates(list); }, () => {});
    return () => { live = false; };
  }, [slug]);
  const people = editorPeople(savedName, teammates, extra, bots);
  const [cur, setCur] = useState(() => avatarKey(initial) || "claude");
  // On a phone the editor opens on the bot that was tapped; "‹ All faces" goes to the list.
  const [view, setView] = useState<"list" | "detail">("detail");
  const [mood, setMood] = useState<FaceMood>("working");
  const person = people.find((p) => p.who === cur) ?? { who: cur, label: cur };
  const look = draft?.look ?? avatarFor(cur, saved);

  const pick = (next: AvatarLook) => {
    if (sameLook(next, look) || draft?.unavailable) return;
    if (draft) return draft.pick(next);
    // The default is kept as "no choice", so a later change to the defaults still reaches it.
    const p = sameLook(next, defaultAvatar(cur)) ? (hasSavedLook(saved, cur) ? resetAvatar(cur) : null) : saveAvatar(cur, next);
    p?.catch(failed);
  };

  // A named bot's name (Claude's, Codex's): saves a moment after the last key, or when the field is left. The text is
  // the shown bot's; a name still waiting saves to the bot it was typed for.
  const nameBot: NamedBot | null = !draft && isNamedBot(cur) ? cur : null;
  const typedName = (bot: NamedBot, s: SavedAvatars) => { const n = botName(s, bot); return n === BOT_NAMES[bot] ? "" : n; };
  const [nameText, setNameText] = useState(() => (nameBot ? typedName(nameBot, saved) : ""));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingName = useRef<{ bot: NamedBot; text: string } | null>(null);
  const flushName = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const p = pendingName.current;
    pendingName.current = null;
    if (p === null) return;
    const next = cleanBotName(p.text, p.bot);
    if ((next || BOT_NAMES[p.bot]) === botName(currentSaved.current, p.bot)) return;
    saveBotName(p.bot, next).catch((e) => {
      failed(e);
      if (curRef.current === p.bot) setNameText(typedName(p.bot, currentSaved.current));
    });
  };
  const curRef = useRef(cur);
  curRef.current = cur;
  const currentSaved = useRef(saved);
  currentSaved.current = saved;
  const flushRef = useRef(flushName);
  flushRef.current = flushName;
  useEffect(() => () => flushRef.current(), []); // closing the editor saves a name still waiting
  const typeName = (v: string) => {
    if (!nameBot) return;
    setNameText(v);
    pendingName.current = { bot: nameBot, text: v };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flushName, NAME_SAVE_MS);
  };

  // The animals an AI wears now (its own left out), marked "Codex uses this" in the list; still free to pick.
  const worn = aiAnimals(saved);
  const usedBy = (a: (typeof AVATAR_ANIMALS)[number]) => usedByText((worn.get(a) ?? []).filter((ai) => ai !== cur).map((ai) => botName(saved, ai)));

  const def = defaultAvatar(cur);
  const isDefault = sameLook(look, def) && (!nameBot || botName(saved, nameBot) === BOT_NAMES[nameBot]);
  const reset = async () => {
    if (draft) return draft.unavailable ? undefined : draft.pick(null);
    try {
      if (hasSavedLook(saved, cur)) await resetAvatar(cur);
      if (nameBot) {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        pendingName.current = null;
        setNameText("");
        if (botName(currentSaved.current, nameBot) !== BOT_NAMES[nameBot]) await saveBotName(nameBot, "");
      }
    } catch (e) {
      failed(e);
      if (nameBot) setNameText(typedName(nameBot, currentSaved.current));
    }
  };

  const choose = (who: string) => {
    flushName();
    setCur(who);
    setNameText(isNamedBot(who) ? typedName(who, currentSaved.current) : "");
    setView("detail");
  };

  // The chosen bot stays in view in the list.
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[aria-current='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [cur, view]);

  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (draft?.unavailable && document.activeElement === document.body) detail.current?.closest<HTMLElement>(".modal")?.focus();
  }, [draft?.unavailable]);
  const ids = useId();
  const showList = !draft && (!phone || view === "list");
  const showDetail = !phone || view === "detail";
  const labelOf = (p: AvatarPerson) => (isNamedBot(p.who) ? botName(saved, p.who) : p.label);

  // On document.body: the Team page sits in panels that may clip or transform a fixed overlay.
  return createPortal(
    <Modal stackedBack={draft?.stacked} title={draft ? `Face for @${initial}` : "Avatars"} wide={!draft} className="ave-modal" onClose={onClose}>
      <p className="ave-sub" role={draft?.unavailable ? "alert" : undefined}>{draft
        ? draft.unavailable ?? "Close to return to Edit. Save there to change the face for this handle on every board."
        : "Shared by every board."}</p>
      <div className={draft ? "ave-body ave-draft" : "ave-body"}>
        {showList && (
          <nav className="ave-bots" aria-label="Faces" ref={list}>
            {people.map((p) => {
              const l = avatarFor(p.who, saved);
              return (
                <button key={p.who} type="button" className="ave-bot" aria-current={p.who === cur} onClick={() => choose(p.who)}>
                  <AvatarFace look={l} size={32} />
                  <span className="ave-bot-t">
                    <span className="ave-bot-n">{labelOf(p)}</span>
                    <span className="ave-bot-s">{lookLine(l)}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        )}
        {showDetail && (
          <div className="ave-detail" ref={detail}>
            {phone && !draft && <button type="button" className="btn ave-back" onClick={() => { flushName(); setView("list"); }}>‹ All faces</button>}
            <div className="ave-pv">
              <AvatarFace look={look} mood={mood} size={120} live className="ave-live" />
              <div className="ave-pv-side">
                <div className="ave-pv-name">{labelOf(person)}</div>
                <div className="ave-moods" role="group" aria-label="Try a mood">
                  {TRY_MOODS.map((m) => (
                    <button key={m} type="button" aria-pressed={mood === m} onClick={() => setMood(m)}>{MOOD_LABELS[m]}</button>
                  ))}
                </div>
              </div>
            </div>
            {nameBot && (
              <div className="ave-name">
                <label htmlFor={`${ids}-name`}>Name</label>
                <input id={`${ids}-name`} type="text" value={nameText} placeholder={BOT_NAMES[nameBot]} maxLength={MAX_CLAUDE_NAME}
                  autoComplete="off" spellCheck={false} enterKeyHint="done" aria-describedby={`${ids}-name-hint`}
                  onChange={(e) => typeName(e.target.value)} onBlur={flushName}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); flushName(); } }} />
                <small id={`${ids}-name-hint`}>Shown in place of “{BOT_NAMES[nameBot]}” on every board.</small>
              </div>
            )}
            <section className="ave-sec" aria-labelledby={`${ids}-animal`}>
              <h4 id={`${ids}-animal`}>Animal</h4>
              <div className="ave-animals" role="radiogroup" aria-labelledby={`${ids}-animal`}>
                {AVATAR_ANIMALS.map((a) => {
                  const on = look.animal === a;
                  const used = usedBy(a);
                  return (
                    <button key={a} type="button" role="radio" aria-checked={on} disabled={!!draft?.unavailable} className="ave-opt" onClick={() => pick(pickAnimal(a))}>
                      <AvatarFace look={{ animal: a, tile: on ? look.tile : ANIMALS[a].tile }} size={48} />
                      <span>{ANIMALS[a].name}</span>
                      {used && <small className="ave-used">{used}</small>}
                    </button>
                  );
                })}
              </div>
            </section>
            <section className="ave-sec" aria-labelledby={`${ids}-tile`}>
              <h4 id={`${ids}-tile`}>Tile colour</h4>
              <div className="ave-tiles" role="radiogroup" aria-labelledby={`${ids}-tile`}>
                {AVATAR_TILES.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={look.tile === t} aria-label={tileLabel(t)} title={tileLabel(t)} disabled={!!draft?.unavailable} className="ave-sw"
                    onClick={() => pick({ animal: look.animal, tile: t })}>
                    <AvatarFace look={{ animal: look.animal, tile: t }} size={40} />
                  </button>
                ))}
              </div>
            </section>
            <button type="button" className="btn ave-reset" onClick={() => void reset()} disabled={isDefault || !!draft?.unavailable}
              title={`Back to ${labelOf(person)}'s default: ${lookLine(def)}`}>Reset to default</button>
          </div>
        )}
      </div>
    </Modal>,
    document.body,
  );
}
