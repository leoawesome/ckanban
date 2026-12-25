import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { api, NotStarted } from "../../lib/api";
import { browserStore, forget } from "../../lib/drafts";
import { dismissToast, toast } from "../../components/toast";
import { changeComments, sendComments, useComments, useSending } from "../files/commentStore";
import { CommentEditor, deleteWithUndo } from "../files/MockComments";
import { MAX_COMMENTS, newMarkId, sentLabel, type MockPart, type PartRect } from "../files/mockParts";
import { dropUnused, keepPicture, picturesKey, readPicture, uploadPictures, type Shot } from "./pictures";
import { viewId, viewsOf, webComments, webKey, webMessage, type NumberedWeb, type WebComment } from "./webMessage";
import type { WebSession } from "./webSession";
import type { FromBoard, PictureHead, WebPage } from "./webTalk";

/** The held picture on the screen now. */
interface Held extends Shot { id: string; url: string }
/** `shot`: the picture the part was picked in; the page can go on under an open editor. */
interface Editing { id: string | null; part: MockPart; rect: PartRect | null; shot: Held | null }
/** "look": what is under the mouse or the keyboard's cross. "take": the user picked it. */
interface Pick { why: "look" | "take"; x: number; y: number }

/** An answer that doesn't come: the next question may go out. */
const PICK_WAIT_MS = 5000;
/** The board takes a new picture right after each pick, for a page that moved since the last one; it comes within this. */
const FOLLOWS_MS = 2000;

export interface WebCommentsView {
  on: boolean;
  setOn: (on: boolean) => void;
  list: NumberedWeb[];
  missing: ReadonlySet<string>;
  /** They are being sent: nothing can be changed. */
  locked: boolean;
  /** A held picture stands there: parts can be picked. */
  ready: boolean;
  /** The part under the mouse or the cross. */
  look: { part: MockPart; rect: PartRect } | null;
  /** Numbers to draw on the held picture. */
  marks: { id: string; n: number; rect: PartRect; at: boolean }[];
  /** The part being written about, when it has no number yet. */
  picked: PartRect | null;
  editing: boolean;
  /** Words stand in the open editor that aren't added yet: true, and the cursor goes there. */
  busy: () => boolean;
  ask: (why: Pick["why"], x: number, y: number) => void;
  leave: () => void;
  /** The held page moved: where the parts are isn't known until the board says. */
  moved: () => void;
  edit: (id: string) => void;
  remove: (id: string) => void;
  send: () => Promise<void>;
  editor: ReactNode;
  onSharp: (head: PictureHead, bytes: ArrayBuffer, page: WebPage) => void;
  onPart: (m: Extract<FromBoard, { t: "part" }>) => void;
  onParts: (m: Extract<FromBoard, { t: "parts" }>) => void;
}

const bare = ({ n: _, ...c }: NumberedWeb): WebComment => c;

/** Comments on the pages of one browser window: the held picture, picking parts, what is written and sending it. */
export function useWebComments({ slug, chatId, session, page, canvas, width, onSent }: {
  slug: string;
  /** The ticket whose chat gets the message. */
  chatId: string;
  session: () => WebSession;
  page: WebPage | null;
  /** Where the picture stands on the screen. */
  canvas: RefObject<HTMLCanvasElement>;
  /** How wide the page is on the screen, as the board was told. */
  width: () => number;
  onSent: () => void;
}): WebCommentsView {
  const key = webKey(slug, chatId);
  const saved = useComments(key);
  const list = useMemo(() => webComments(saved), [saved]);
  const sending = useSending(key);
  const [on, turn] = useState(false);
  const [held, setHeld] = useState<Held | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [rects, setRects] = useState<ReadonlyMap<string, PartRect>>(new Map());
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [look, setLook] = useState<WebCommentsView["look"]>(null);
  /** Words typed in the open editor and not added yet. */
  const typed = useRef(false);
  const asked = useRef<(Pick & { at: number }) | null>(null);
  const next = useRef<Pick | null>(null);
  /** When the part of the open editor was picked. */
  const pickedAt = useRef(0);
  /** The full address of each held picture, to get back to it: never saved, it may hold a secret. */
  const full = useRef(new Map<string, string>());
  const now = useRef({ list, sending, on, held, editing });
  now.current = { list, sending, on, held, editing };

  useEffect(() => { void dropUnused(); }, []);

  const change = useCallback((fn: (all: WebComment[]) => WebComment[]) => {
    changeComments(key, (all) => fn(webComments(all).map(bare)));
    void dropUnused();
  }, [key]);

  const setOn = useCallback((want: boolean) => {
    turn(want);
    setHeld(null);
    setLook(null);
    asked.current = next.current = null;
  }, []);

  const here = list.filter((c) => c.url === held?.url);
  const ids = here.map((c) => c.id).join();
  // Each held picture, and each comment more or less on it: where are its parts now?
  useEffect(() => {
    if (!held || !here.length) return setMissing(new Set());
    session().send({ t: "find", parts: here.map(({ id, selector, key }) => ({ id, selector, key })) });
  }, [held, ids]);

  const ask = useCallback((why: Pick["why"], x: number, y: number) => {
    // One question at a time: the answers don't say which one they belong to.
    if (asked.current && Date.now() - asked.current.at < PICK_WAIT_MS) {
      if (why === "take" || next.current?.why !== "take") next.current = { why, x, y };
      return;
    }
    if (session().send({ t: "pick", x, y })) asked.current = { why, x, y, at: Date.now() };
  }, []);

  const onPart = useCallback((m: Extract<FromBoard, { t: "part" }>) => {
    const was = asked.current;
    asked.current = null;
    const after = next.current;
    next.current = null;
    const { on, held, list, sending, editing } = now.current;
    if (!was || !on || !held) return;
    const got = m.part && m.rect ? { part: m.part, rect: m.rect } : null;
    if (after) ask(after.why, after.x, after.y);
    if (was.why === "look") return setLook(got);
    if (sending) return;
    if (editing && typed.current) return document.querySelector<HTMLElement>(".mc-note")?.focus();
    if (!got) return void toast("There is nothing to comment on there. Pick another part.");
    const old = list.find((c) => c.url === held.url && c.selector === got.part.selector && c.key === got.part.key);
    if (old) setEditing({ id: old.id, part: old, rect: got.rect, shot: held });
    else if (list.length >= MAX_COMMENTS) toast(`${MAX_COMMENTS} comments is the most for one message. Send these first.`);
    else {
      pickedAt.current = Date.now();
      setEditing({ id: null, part: got.part, rect: got.rect, shot: held });
    }
  }, []);

  const onParts = useCallback((m: Extract<FromBoard, { t: "parts" }>) => {
    const { list, sending, held } = now.current;
    const ours = new Set(list.filter((c) => c.url === held?.url).map((c) => c.id));
    setRects(m.found);
    setMissing(new Set(m.missing.filter((id) => ours.has(id))));
    const to = new Map(m.moved.map((x) => [x.id, x.selector]));
    if (!sending && list.some((c) => ours.has(c.id) && to.has(c.id) && to.get(c.id) !== c.selector)) {
      change((all) => all.map((c) => (ours.has(c.id) && to.has(c.id) ? { ...c, selector: to.get(c.id)! } : c)));
    }
  }, [change]);

  const onSharp = useCallback((_: PictureHead, bytes: ArrayBuffer, { url, share }: WebPage) => {
    if (!now.current.on || !share) return;
    const id = viewId(share, bytes);
    full.current.set(id, url);
    const held = { id, url: share, bytes, width: width() };
    setHeld(held);
    // The part's place was measured in the page as it is on this picture.
    if (Date.now() - pickedAt.current < FOLLOWS_MS) setEditing((e) => (e && !e.id && e.shot?.url === share ? { ...e, shot: held } : e));
    setLook(null);
  }, []);

  const moved = useCallback(() => { setRects(new Map()); setLook(null); }, []);

  const remove = (id: string) => {
    const c = list.find((x) => x.id === id);
    if (!c || sending) return;
    // Its picture goes when no other comment needs it. Undo has it as long as its message stands.
    const picture = readPicture(key, c.view);
    deleteWithUndo(key, id, () => { void picture.then((shot) => { if (shot) void keepPicture(key, c.view, shot); }); });
    void dropUnused();
  };
  const close = () => { typed.current = false; setEditing(null); };
  const busy = () => {
    if (typed.current) document.querySelector<HTMLElement>(".mc-note")?.focus();
    return typed.current;
  };
  const edit = (id: string) => {
    const c = list.find((x) => x.id === id);
    if (!c || sending) return;
    if (busy()) return;
    const there = full.current.get(c.view);
    const here = there ? there === page?.url : c.url === page?.share;
    if (!here) session().open(there ?? c.url);
    if (!on) setOn(true);
    setEditing({ id, part: c, rect: rects.get(id) ?? (here ? c.rect : null), shot: null });
  };

  const old = editing?.id ? list.find((c) => c.id === editing.id) : undefined;
  const editor = editing && (
    <CommentEditor key={editing.id ?? `new ${editing.part.selector} ${editing.part.key}`} part={editing.part} note={old?.note ?? ""} old={!!old}
      place={() => {
        const box = canvas.current?.getBoundingClientRect();
        const r = editing.rect;
        return box ? { box, rect: r && { x: r.x * box.width, y: r.y * box.height, w: r.w * box.width, h: r.h * box.height } } : null;
      }}
      onTyped={(dirty) => { typed.current = dirty; }} onClose={close}
      onSave={(note) => {
        const { part, rect, shot } = editing;
        if (old) change((all) => all.map((c) => (c.id === old.id ? { ...c, note } : c)));
        else if (rect && shot) {
          const { kind, words, near, selector, key: around } = part;
          const c: WebComment = { id: newMarkId(), kind, words, near, selector, key: around, note, url: shot.url, view: shot.id, rect };
          change((all) => [...all, c]);
          void keepPicture(key, shot.id, { bytes: shot.bytes, width: shot.width });
          setRects((all) => new Map(all).set(c.id, rect));
        }
        close();
      }}
      onDelete={() => { if (old) remove(old.id); close(); }} />
  );

  const failed = useRef(0);
  const send = async () => {
    let without = 0;
    try {
      const n = await sendComments(key, async (all) => {
        const list = webComments(all), views = viewsOf(list);
        const pictures = await uploadPictures(key, views);
        without = views.filter((v) => !pictures.has(v.id)).length;
        return webMessage(list, (v) => pictures.get(v.id) ?? null);
      }, (text, requestId, own) => api.chat(slug, chatId, text, { typed: false, own, requestId }));
      if (!n) return;
      forget(browserStore(), picturesKey(key));
      void dropUnused();
      dismissToast(failed.current);
      toast(`${sentLabel(n)}${without ? `, but ${without} picture${without === 1 ? "" : "s"} couldn't be added` : ""}`, { tone: "ok" });
      onSent();
    } catch (e) {
      if (!(e instanceof NotStarted)) failed.current = toast(`Comments not sent: ${e instanceof Error ? e.message : e}`, { tone: "error" });
    }
  };

  return {
    on, setOn, list, missing, locked: sending, ready: on && !!held, look: editing ? null : look, editing: !!editing, busy,
    marks: held ? here.flatMap((c) => { const rect = rects.get(c.id); return rect ? [{ id: c.id, n: c.n, rect, at: editing?.id === c.id }] : []; }) : [],
    picked: editing && !editing.id && editing.shot?.id === held?.id ? editing.rect : null,
    ask, leave: () => { if (next.current?.why === "look") next.current = null; setLook(null); }, moved, edit, remove, send, editor, onSharp, onPart, onParts,
  };
}
