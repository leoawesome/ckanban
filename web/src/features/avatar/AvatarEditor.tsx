import { AvatarTileSvg } from "./AvatarFrame";
import { RadioGroup } from "../desk/rows";
// Teammate and human faces. Picks save immediately unless the Team form owns the draft.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";
import { toast } from "../../components/toast";
import { usePhone } from "../../hooks/usePhone";
import { api } from "../../lib/api";
import { ANIMALS, tileLabel } from "./animals";
import { AvatarFace, resetAvatar, saveAvatar, useSavedAvatars } from "./AvatarFace";
import { editorPeople, lookLine, pickAnimal, sameLook, type AvatarPerson } from "./avatarEditorText";
import {
  AVATAR_ANIMALS, AVATAR_MOODS, AVATAR_TILES, avatarFor, avatarKey, defaultAvatar, type AvatarLook, type FaceMood, type SavedAvatars,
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

/** Whether a bot has its own animal or tile saved (Claude's entry may hold only a name). */
const hasSavedLook = (saved: SavedAvatars, who: string) => {
  const e = saved[avatarKey(who)];
  return !!e && typeof e === "object" && ("animal" in e || "tile" in e);
};

const failed = (e: unknown) => toast(`Couldn't save the avatar: ${(e as Error)?.message || "the board didn't answer"}. The saved one is back.`, { tone: "error" });

/** Team Edit stages changes in its own draft. Only that form can submit a checked face. */
type FaceDraft = { look: AvatarLook; unavailable: string | null; pick: (look: AvatarLook | null) => void };

export function AvatarEditor({ slug, initial, extra, onClose, draft }: { draft?: FaceDraft; slug: string | null; initial: string; extra: AvatarPerson[]; onClose: () => void }) {
  const phone = usePhone();
  const saved = useSavedAvatars();
  const [teammates, setTeammates] = useState<{ name: string; role?: string }[] | null>(null);
  useEffect(() => {
    if (!slug) return;
    let live = true;
    api.teammates(slug).then(({ teammates }) => { if (live) setTeammates(teammates.map(m => ({name: m.name, role: m.label}))); }, () => {});
    return () => { live = false; };
  }, [slug]);
  const people = editorPeople(teammates, extra);
  const [cur, setCur] = useState(() => avatarKey(initial) || "you");
  // On a phone the editor opens on the bot that was tapped; "‹ All faces" goes to the list.
  const [view, setView] = useState<"list" | "detail">("detail");
  const [mood, setMood] = useState<FaceMood>("working");
  const person = people.find((p) => p.who === cur) ?? { who: cur, label: /^[a-f0-9]{32}$/.test(cur) ? "Teammate" : cur };
  const look = draft?.look ?? avatarFor(cur, saved);

  const pick = (next: AvatarLook) => {
    if (sameLook(next, look) || draft?.unavailable) return;
    if (draft) return draft.pick(next);
    // Explicit ID defaults prevent a reset from restoring a retired legacy choice.
    if (/^[a-f0-9]{32}$/.test(cur)) return void saveAvatar(cur, next).catch(failed);
    const p = sameLook(next, defaultAvatar(cur)) ? (hasSavedLook(saved, cur) ? resetAvatar(cur) : null) : saveAvatar(cur, next);
    p?.catch(failed);
  };

  const def = defaultAvatar(cur);
  const isDefault = sameLook(look, def);
  const reset = async () => {
    if (draft) return draft.unavailable ? undefined : draft.pick(null);
    try {
      if (/^[a-f0-9]{32}$/.test(cur)) await saveAvatar(cur, def);
      else if (hasSavedLook(saved, cur)) await resetAvatar(cur);
    } catch (e) {
      failed(e);
    }
  };

  const choose = (who: string) => {
    setCur(who);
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
  const showList = !draft && (!phone || view === "list");
  const showDetail = !phone || view === "detail";
  const labelOf = (p: AvatarPerson) => p.label;

  // On document.body: the Team page sits in panels that may clip or transform a fixed overlay.
  return createPortal(
    <Modal title={draft ? `Face for @${initial}` : "Avatars"} wide={!draft} className="ave-modal" onClose={onClose}>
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
            {phone && !draft && <button type="button" className="btn ave-back" onClick={() => { setView("list"); }}>‹ All faces</button>}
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
            <FacePicker look={look} pick={pick} disabled={!!draft?.unavailable} />
            <button type="button" className="btn ave-reset" onClick={() => void reset()} disabled={isDefault || !!draft?.unavailable}
              title={`Back to ${labelOf(person)}'s default: ${lookLine(def)}`}>Reset to default</button>
          </div>
        )}
      </div>
    </Modal>,
    document.body,
  );
}

export function FacePicker({ look, pick, disabled, compact }: {
  look?: AvatarLook; pick: (look: AvatarLook) => void; disabled?: boolean; compact?: boolean;
}) {
  const ids = useId();
  return <>
    <section className="ave-sec" aria-labelledby={`${ids}-animal`}>
      <h4 id={`${ids}-animal`}>Animal</h4>
      <RadioGroup className="ave-animals" label="Animal">
        {AVATAR_ANIMALS.map((a) => {
          const on = look?.animal === a;
          return (
            <button key={a} type="button" role="radio" aria-checked={on} disabled={disabled} className="ave-opt" onClick={() => pick(pickAnimal(a))}>
              <AvatarFace look={{ animal: a, tile: on ? look.tile : ANIMALS[a].tile }} size={compact ? 44 : 48} />
              <span>{ANIMALS[a].name}</span>
            </button>
          );
        })}
      </RadioGroup>
    </section>
    {look && <section className="ave-sec" aria-labelledby={`${ids}-tile`}>
      <h4 id={`${ids}-tile`}>{compact ? "Colour" : "Tile colour"}</h4>
      <RadioGroup className="ave-tiles" label={compact ? "Colour" : "Tile colour"}>
        {AVATAR_TILES.map((t) => (
          <button key={t} type="button" role="radio" aria-checked={look.tile === t} aria-label={tileLabel(t)} title={tileLabel(t)} disabled={disabled} className="ave-sw"
            onClick={() => pick({ animal: look.animal, tile: t })}>
            {compact ? <AvatarTileSvg tile={t} size={32} /> : <AvatarFace look={{ animal: look.animal, tile: t }} size={40} />}
          </button>
        ))}
      </RadioGroup>
    </section>}
  </>;
}
