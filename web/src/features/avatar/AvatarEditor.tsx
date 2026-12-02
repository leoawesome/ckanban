// The avatar editor: a list of bots (Claude, You, every teammate) and the chosen bot's detail: a big live preview with
// the moods to try, Claude's name, the animal and the tile colour. Each pick saves at once for every board (no Save
// button); a failed save says so and puts the saved choice back. Desktop: the list on the left, the detail on the
// right. Phone: the list, then the detail with "‹ All bots".
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { api } from "../../lib/api";
import { ANIMALS, tileLabel } from "./animals";
import { AvatarFace, resetAvatar, saveAvatar, saveClaudeName, useClaudeName, useSavedAvatars } from "./AvatarFace";
import { editorPeople, lookLine, pickAnimal, sameLook, type AvatarPerson } from "./avatarEditorText";
import {
  AVATAR_ANIMALS, AVATAR_MOODS, AVATAR_TILES, avatarFor, avatarKey, claudeName, cleanClaudeName, defaultAvatar, DEFAULT_CLAUDE_NAME, MAX_CLAUDE_NAME,
  type AvatarLook, type AvatarMood, type SavedAvatars,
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

const MOOD_LABELS: Record<AvatarMood, string> = { idle: "Idle", thinking: "Thinking", working: "Working", waiting: "Waiting", done: "Done", failed: "Failed" };
/** How long the name waits after the last key before it saves. */
const NAME_SAVE_MS = 600;

/** Whether a bot has its own animal or tile saved (Claude's entry may hold only a name). */
const hasSavedLook = (saved: SavedAvatars, who: string) => {
  const e = saved[avatarKey(who)];
  return !!e && typeof e === "object" && ("animal" in e || "tile" in e);
};

const failed = (e: unknown) => toast(`Couldn't save the avatar: ${(e as Error)?.message || "the board didn't answer"}. The saved one is back.`, { tone: "error" });

export function AvatarEditor({ slug, initial, extra, onClose }: { slug: string | null; initial: string; extra: AvatarPerson[]; onClose: () => void }) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const savedName = useClaudeName();
  const [teammates, setTeammates] = useState<{ name: string; role?: string }[] | null>(null);
  useEffect(() => {
    if (!slug) return;
    let live = true;
    api.huddlePresets(slug).then((list) => { if (live) setTeammates(list); }, () => {});
    return () => { live = false; };
  }, [slug]);
  const people = editorPeople(savedName, teammates, extra);
  const [cur, setCur] = useState(() => avatarKey(initial) || "claude");
  // On a phone the editor opens on the bot that was tapped; "‹ All bots" goes to the list.
  const [view, setView] = useState<"list" | "detail">("detail");
  const [mood, setMood] = useState<AvatarMood>("working");
  const person = people.find((p) => p.who === cur) ?? { who: cur, label: cur };
  const look = avatarFor(cur, saved);

  const pick = (next: AvatarLook) => {
    if (sameLook(next, look)) return;
    // The default is kept as "no choice", so a later change to the defaults still reaches it.
    const p = sameLook(next, defaultAvatar(cur)) ? (hasSavedLook(saved, cur) ? resetAvatar(cur) : null) : saveAvatar(cur, next);
    p?.catch(failed);
  };

  // Claude's name: saves a moment after the last key, or when the field is left.
  const [nameText, setNameText] = useState(savedName === DEFAULT_CLAUDE_NAME ? "" : savedName);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingName = useRef<string | null>(null);
  const flushName = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const v = pendingName.current;
    pendingName.current = null;
    if (v === null) return;
    const next = cleanClaudeName(v);
    if ((next || DEFAULT_CLAUDE_NAME) === claudeName(currentSaved.current)) return;
    saveClaudeName(next).catch((e) => {
      failed(e);
      const back = claudeName(currentSaved.current);
      setNameText(back === DEFAULT_CLAUDE_NAME ? "" : back);
    });
  };
  const currentSaved = useRef(saved);
  currentSaved.current = saved;
  const flushRef = useRef(flushName);
  flushRef.current = flushName;
  useEffect(() => () => flushRef.current(), []); // closing the editor saves a name still waiting
  const typeName = (v: string) => {
    setNameText(v);
    pendingName.current = v;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flushName, NAME_SAVE_MS);
  };

  const def = defaultAvatar(cur);
  const isDefault = sameLook(look, def) && (cur !== "claude" || savedName === DEFAULT_CLAUDE_NAME);
  const reset = async () => {
    try {
      if (hasSavedLook(saved, cur)) await resetAvatar(cur);
      if (cur === "claude") {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        pendingName.current = null;
        setNameText("");
        if (claudeName(currentSaved.current) !== DEFAULT_CLAUDE_NAME) await saveClaudeName("");
      }
    } catch (e) {
      failed(e);
      if (cur === "claude") {
        const back = claudeName(currentSaved.current);
        setNameText(back === DEFAULT_CLAUDE_NAME ? "" : back);
      }
    }
  };

  const choose = (who: string) => {
    flushName();
    setCur(who);
    setView("detail");
  };

  // The chosen bot stays in view in the list.
  const list = useRef<HTMLElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[aria-current='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [cur, view]);

  const ids = useId();
  const showList = !phone || view === "list";
  const showDetail = !phone || view === "detail";
  const labelOf = (p: AvatarPerson) => (p.who === "claude" ? savedName : p.label);

  // On document.body: the Team page sits in panels that may clip or transform a fixed overlay.
  return createPortal(
    <Modal title="Avatars" wide className="ave-modal" onClose={onClose}>
      <p className="ave-sub">Shared by every board.</p>
      <div className="ave-body">
        {showList && (
          <nav className="ave-bots" aria-label="Bots" ref={list}>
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
          <div className="ave-detail">
            {phone && <button type="button" className="btn ave-back" onClick={() => { flushName(); setView("list"); }}>‹ All bots</button>}
            <div className="ave-pv">
              <AvatarFace look={look} mood={mood} size={120} live className="ave-live" />
              <div className="ave-pv-side">
                <div className="ave-pv-name">{labelOf(person)}</div>
                <div className="ave-moods" role="group" aria-label="Try a mood">
                  {AVATAR_MOODS.map((m) => (
                    <button key={m} type="button" aria-pressed={mood === m} onClick={() => setMood(m)}>{MOOD_LABELS[m]}</button>
                  ))}
                </div>
              </div>
            </div>
            {cur === "claude" && (
              <div className="ave-name">
                <label htmlFor={`${ids}-name`}>Name</label>
                <input id={`${ids}-name`} type="text" value={nameText} placeholder={DEFAULT_CLAUDE_NAME} maxLength={MAX_CLAUDE_NAME}
                  autoComplete="off" spellCheck={false} enterKeyHint="done" aria-describedby={`${ids}-name-hint`}
                  onChange={(e) => typeName(e.target.value)} onBlur={flushName}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); flushName(); } }} />
                <small id={`${ids}-name-hint`}>Shown in place of “Claude” on every board.</small>
              </div>
            )}
            <section className="ave-sec" aria-labelledby={`${ids}-animal`}>
              <h4 id={`${ids}-animal`}>Animal</h4>
              <div className="ave-animals" role="radiogroup" aria-labelledby={`${ids}-animal`}>
                {AVATAR_ANIMALS.map((a) => {
                  const on = look.animal === a;
                  return (
                    <button key={a} type="button" role="radio" aria-checked={on} className="ave-opt" onClick={() => pick(pickAnimal(a))}>
                      <AvatarFace look={{ animal: a, tile: on ? look.tile : ANIMALS[a].tile }} size={48} />
                      <span>{ANIMALS[a].name}</span>
                    </button>
                  );
                })}
              </div>
            </section>
            <section className="ave-sec" aria-labelledby={`${ids}-tile`}>
              <h4 id={`${ids}-tile`}>Tile colour</h4>
              <div className="ave-tiles" role="radiogroup" aria-labelledby={`${ids}-tile`}>
                {AVATAR_TILES.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={look.tile === t} aria-label={tileLabel(t)} title={tileLabel(t)} className="ave-sw"
                    onClick={() => pick({ animal: look.animal, tile: t })}>
                    <AvatarFace look={{ animal: look.animal, tile: t }} size={40} />
                  </button>
                ))}
              </div>
            </section>
            <button type="button" className="btn ave-reset" onClick={() => void reset()} disabled={isDefault}
              title={`Back to ${labelOf(person)}'s default: ${lookLine(def)}`}>Reset to default</button>
          </div>
        )}
      </div>
    </Modal>,
    document.body,
  );
}
