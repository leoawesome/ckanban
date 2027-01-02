import { useCallback, useState, useEffect, useContext, type ReactNode } from "react";
import { toast } from "../../components/toast";
import { roleLook } from "../joining/joinText";
import { FacePicker } from "../avatar/AvatarEditor";
import { lookLine } from "../avatar/avatarEditorText";
import type { AvatarLook } from "../avatar/avatarLook";
import { loadAvatars } from "../avatar/AvatarFace";
import { Modal, useFormDirty } from "../../components/Modal";
import { aiHere, GetAi } from "../joining/GetAi";
import { useProviders } from "../../hooks/useProviders";
import { SavedNote, useSavedFlash } from "../../components/formParts";
import { ConnectBox } from "../connections/ConnectBox";
import { KeysBox } from "../connections/KeysBox";
import { api, subscribe, type TeamAi, type SessionEntry } from "../../lib/api";
import { AI_NAMES } from "../../lib/models";
import { RunsOnPicker, type RunsOn } from "./RunsOnSheet";
import { ChatRulesDialog } from "../chatpage/ChatRulesDialog";
import { makeMain } from "../chatpage/makeMain";
import { BoltIcon, BoardIcon, ChatIcon, FileTextIcon, LockIcon, StarIcon, ThoughtIcon } from "../../components/icons";
import { Line, AccountsLine, type ProfileParts } from "./TeammatePage";
import {
  BotNavigation,
  post,
  homePath,
  useConnectionNames,
  useAction,
  type Home,
  type Note,
  type Page,
  type Access,
  type Profile,
} from "./botHome";
import { HomeBoardSheet } from "./HomeBoardSheet";
import { BotRoutines } from "./BotRoutines";

type Target = { slug: string; id: string };
function AccessList({ value: v }: { value: Access }) {
  const names = useConnectionNames(v.connections.length > 0);
  return (
    <div>
      {[AI_NAMES[v.agent.provider], v.agent.model, v.agent.effort].filter(Boolean).join(" · ")}
      <p>Connections on this board · {v.connections.map((id) => names.get(id) ?? id).join(", ") || "None"}</p>
      {[v.unavailable, v.localRoutineReason, v.outsideRoutineReason].map((s, i) => s && <p key={i}>{s}</p>)}
    </div>
  );
}
type Preview = { from: Access; to: Access; revision: number; profile: Profile };
export function BotEditor({
  slug,
  ais: initial,
  existing,
  onClose,
  saved,
}: {
  slug: string;
  ais: TeamAi[] | null;
  existing?: { id: string; home: Home };
  onClose: () => void;
  saved: (id: string) => void;
}) {
  const providers = useProviders();
  const [getting, setGetting] = useState<RunsOn["provider"]>();
  const [gallery, setGallery] = useState<TeamAi[]>();
  const ais = gallery ?? initial;
  const [faces, setFaces] = useState<Record<string, AvatarLook>>();
  const load = async () => {
    const data = await api.teammateGallery(slug);
    setGallery(data.ais);
    setFaces(data.faces);
  };
  const old = existing?.home.profile;
  const [label, setLabel] = useState(old?.label ?? ""),
    [name, setName] = useState(old?.name ?? ""),
    [does, setDoes] = useState(old?.does ?? "");
  const [agent, setAgent] = useState<RunsOn>(
    old?.agent ?? { provider: ais?.find((a) => a.ready)?.id ?? "claude", model: null, effort: null },
  );
  const [look, setLook] = useState(false),
    [soul, setSoul] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [face, setFace] = useState<AvatarLook>();
  const [created, setCreated] = useState("");
  const { error, busy, run } = useAction();
  const profile = { name: name.trim() || label.trim().toLowerCase().replace(/\s+/g, "-"), label: label.trim(), does, agent };
  const shown = face ?? (faces && roleLook(`${profile.label} ${profile.name} ${does}`, faces));
  const path = homePath(slug, existing?.id);
  useEffect(() => {
    if (!initial) void run(load);
    else if (!existing) void api.teammateGallery(slug).then(g => setFaces(g.faces), () => {});
  }, [slug]);
  function save() {
    void run(async () => {
      if (existing) {
        if (!preview) {
          setPreview(await post<Preview>(path + "/preview", { revision: existing.home.revision, profile }));
          return;
        }
        await post(path + "/save", { revision: preview.revision, profile: preview.profile, confirm: preview });
        saved(existing.id);
      } else {
        let id = created;
        if (!id) {
          const { revision } = await post<{ revision: number }>(path);
          const result = await post<{ id: string; faceError?: string }>(path + "/create", {
            profile,
            revision,
            face,
            routines: { look: { enabled: look } },
          });
          id = result.id;
          if (result.faceError) toast(result.faceError, { tone: "error" });
          setCreated(id);
          void loadAvatars(true);
        }
        if (soul.trim()) await post(homePath(slug, id) + "/edit", { page: "soul", revision: 0, text: soul });
        saved(id);
      }
    });
  }
  return (
    <Modal
      title={old ? "Change Agent" : "Add a teammate"}
      onClose={() => (created ? saved(created) : onClose())}
      guard={
        !created &&
        (old
          ? label !== old.label || name !== old.name || does !== old.does || agent !== old.agent
          : !!(soul || name || label || does || face))
      }
      guardKind="changes"
    >
      <div className="bot-stack">
        {preview ? (
          <>
            <h3>Current access</h3>
            <AccessList value={preview.from} />
            <h3>After saving</h3>
            <AccessList value={preview.to} />
            <p>
              After an Agent change, {label} starts fresh with a short handover from this board. Its home chat and instructions stay
              with {label}. New work, schedules following this teammate and its jobs (such as watching alerts) use the new Agent
              across boards. Active work and other chats keep theirs.
            </p>
            <button className="btn" onClick={() => setPreview(undefined)}>
              Back to settings
            </button>
          </>
        ) : created ? (
          <p>The teammate is added, but its instructions may not be saved. Try again, or close this and check them.</p>
        ) : (
          <>
            {!old && (
              <label>
                Name
                <input className="tp-field" value={label} onChange={(e) => setLabel(e.target.value)} />
              </label>
            )}
            <details>
              <summary>{profile.name ? "Profile · @" + profile.name : "Handle and description"}</summary>
              {old && (
                <label>
                  Name
                  <input className="tp-field" value={label} onChange={(e) => setLabel(e.target.value)} />
                </label>
              )}
              <label>
                Handle
                <input
                  className="tp-field"
                  value={name}
                  placeholder={profile.name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                What it does
                <input className="tp-field" value={does} onChange={(e) => setDoes(e.target.value)} />
              </label>
            </details>
            {!old && <details className="appearance-picks">
              <summary>Face · {shown ? lookLine(shown) : "Choose automatically"}</summary>
              <FacePicker look={shown} pick={setFace} compact />
              {face && <button type="button" className="btn" onClick={() => setFace(undefined)}>Choose automatically</button>}
            </details>}
            <details open={!!old}>
              <summary>Agent · {[AI_NAMES[agent.provider], agent.model, agent.effort].filter(Boolean).join(" · ")}</summary>
              <RunsOnPicker value={agent} onChange={setAgent} ais={ais} />
              {ais
                ?.filter((a) => !a.ready)
                .map((a) =>
                  getting === a.id ? (
                    <GetAi
                      key={a.id}
                      id={a.id}
                      installed={aiHere(providers, ais, a.id)}
                      onChecked={load}
                      onClose={() => setGetting(undefined)}
                    />
                  ) : (
                    <button className="btn" key={a.id} onClick={() => setGetting(a.id)}>
                      Set up {AI_NAMES[a.id]}
                    </button>
                  ),
                )}
            </details>
            {agent.provider === "claude" && <small>Uses Claude Code’s normal sign-in.</small>}
            {!old && (
              <>
                <label>
                  Instructions only it gets
                  <textarea rows={3} className="tp-field" value={soul} onChange={(e) => setSoul(e.target.value)} />
                </label>
                <label>
                  <input type="checkbox" checked={look} onChange={(e) => setLook(e.target.checked)} /> Look around
                </label>
                <small>It looks at open tickets and the latest changes every hour on weekdays and suggests work. It uses your AI plan.</small>
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="btn primary" disabled={busy || !profile.label} onClick={save}>
          {created ? "Save its instructions again" : old ? (preview ? "Save Agent" : "Preview access") : "Add teammate"}
        </button>
      </div>
    </Modal>
  );
}

type History = { changes: (Note & { kind: string; at: number })[]; next: string | null };
/** A teammate's instructions for one place: the text, Save, and its history with Undo. It is built anew after each save (its
 *  key holds the revision), so whether "Saved" shows is kept by the parent. */
function Notes({ path, page, note, saved, savedShown }: { path: string; page: Page; note: Note; saved: () => void; savedShown: boolean }) {
  const [text, setText] = useState(note.text),
    [history, setHistory] = useState<History>();
  const { run, busy, error } = useAction();
  const dirty = text !== note.text;
  useFormDirty(dirty);
  const where = page.startsWith("board") ? "This board only" : "All boards";
  function load(before?: string | null) {
    void run(async () => setHistory(await post<History>(path + "/history", { page, before })));
  }
  function write(action: string, target?: number) {
    void run(async () => {
      await post(path + "/" + action, { page, revision: note.revision, ...(target ? { target } : { text }) });
      saved();
    });
  }
  return (
    <div className="bot-stack">
      <label>
        {where}
        <textarea className="tp-field" rows={5} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="bot-actions">
        <button type="button" className="btn primary" disabled={busy || !dirty} onClick={() => write("edit")}>
          Save
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => load()}>
          History
        </button>
        <SavedNote shown={savedShown} />
      </div>
      {error && <p role="alert">{error}</p>}
      {history && !history.changes.some((c) => c.revision > 0) && <small>No changes yet</small>}
      {history?.changes
        .filter((c) => c.revision > 0)
        .map((c) => (
          <details key={c.revision}>
            <summary>
              {new Date(c.at).toLocaleString()} · {c.kind}
            </summary>
            <div className="bot-text">{c.text}</div>
            <button
              className="btn"
              disabled={busy || dirty || note.revision - c.revision >= 20}
              onClick={() => write("undo", c.revision)}
            >
              Undo this change
            </button>
          </details>
        ))}
      {history?.next != null && (
        <button className="btn" onClick={() => load(history.next)}>
          Older changes
        </button>
      )}
    </div>
  );
}

function Chat({ slug, id, home, onClose, reload }: Target & { home: Home; onClose: () => void; reload: () => void }) {
  const [text, setText] = useState(""),
    [before, setBefore] = useState<number>(),
    [page, setPage] = useState<{ entries: (SessionEntry & { incomplete?: boolean; retry?: string })[]; start: number }>();
  const { error, busy, run } = useAction();
  const chat = home.chat?.id;
  const retry = home.chat?.homeRetry;
  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === "chat.updated" && chat && e.id === chat && e.profile === slug) reload();
      }),
    [chat, slug, reload],
  );
  const [readError, setReadError] = useState("");
  useEffect(() => {
    if (!chat) return;
    let live = true;
    api.chatConversation(slug, chat, before).then(
      (p) => {
        if (live) {
          setPage(p);
          setReadError("");
        }
      },
      (e) => {
        if (live) setReadError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [chat, slug, before, home.activity.cursor, home.activity.idle, retry]);
  const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (before === undefined) bottom?.scrollIntoView?.({ block: "nearest" });
  }, [page, bottom, before]);
  return (
    <Modal title={home.profile.label + " · " + AI_NAMES[home.profile.agent.provider]} onClose={onClose} guard={!!text}>
      <div className="bot-stack">
        <small>Home chat · {slug}</small>
        {page?.start ? (
          <button className="btn" onClick={() => setBefore(page.start)}>
            Earlier messages
          </button>
        ) : null}
        {page?.entries.map((e, i) => (
          e.incomplete ? (
            <small key={e.uuid}>
              {e.retry && !home.activity.idle ? "Replying…" : e.text}
            </small>
          ) : <div className="bot-text" key={e.uuid}>
            <b>{e.role === "user" ? "You" : home.profile.label}</b>
            {"\n"}
            {e.text}
            {chat && e.connect && (
              <ConnectBox
                slug={slug}
                chatId={chat}
                uuid={e.uuid}
                ask={e.connect}
                answered={home.chat?.connectCards?.[e.uuid]}
                old={before !== undefined || page.entries.slice(i + 1).some((x) => x.connect)}
                onError={setReadError}
              />
            )}
            {chat && e.keys && (
              <KeysBox
                slug={slug}
                chatId={chat}
                uuid={e.uuid}
                ask={e.keys}
                answered={home.chat?.keyCards?.[e.uuid]}
                old={before !== undefined || page.entries.slice(i + 1).some((x) => x.keys)}
                onError={setReadError}
              />
            )}
          </div>
        ))}
        {before !== undefined && (
          <button className="btn" onClick={() => setBefore(undefined)}>
            Latest
          </button>
        )}
        {(error || readError || home.chat?.error) && <p role="alert">{error || readError || home.chat?.error}</p>}
        {before === undefined && home.activity.idle && retry && page?.entries.at(-1)?.retry === retry && (
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const reply = await post<{ accountBlock?: unknown }>(homePath(slug, id) + "/message", { retry });
                if (reply.accountBlock) throw Error("Check the Agent’s sign-in or usage limit and try again.");
                reload();
              })
            }
          >
            Retry last question with {AI_NAMES[home.profile.agent.provider]}
          </button>
        )}
        <textarea
          className="tp-field"
          aria-label="Message"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {home.activity.idle ? (
          <button
            className="btn primary"
            disabled={!text.trim() || busy}
            onClick={() =>
              void run(async () => {
                const reply = await post<{ accountBlock?: unknown }>(homePath(slug, id) + "/message", { text, typed: true });
                if (reply.accountBlock) throw Error("Check the Agent’s sign-in and try again.");
                setText("");
                setBefore(undefined);
                reload();
              })
            }
          >
            Send
          </button>
        ) : (
          <button
            className="btn"
            disabled={busy || !chat}
            onClick={() =>
              void run(async () => {
                await api.chatStop(slug, chat!);
                reload();
              })
            }
          >
            Stop reply
          </button>
        )}
        <div ref={setBottom} />
      </div>
    </Modal>
  );
}

/** Shared teammates add these rows and dialogs to the same layout as local teammates. */
export function BotProfile({ slug, id, ais, refreshTeam, onAccounts, layout, jobs, hidden }: Target & {
  ais: TeamAi[] | null;
  refreshTeam: () => void;
  onAccounts: () => void;
  layout: (parts: ProfileParts) => ReactNode;
  jobs?: ReactNode;
  hidden?: boolean;
}) {
  const [alerts, setAlerts] = useState<HTMLDivElement | null>(null);
  const path = homePath(slug, id);
  const nav = useContext(BotNavigation);
  const page = nav?.chatPage;
  const mate = page?.state?.on && page.state.chats.find((c) => c.bot === id);
  const [home, setHome] = useState<Home>(),
    [error, setError] = useState(""),
    [tick, setTick] = useState(0);
  const [panel, setPanel] = useState<"agent" | "chat" | "soul" | "home" | "rules" | "access">(),
    [notice, setNotice] = useState("");
  const flashes = { soul: useSavedFlash(), boardSoul: useSavedFlash() };
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let live = true,
      t: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const h = await post<Home>(path);
        if (live) {
          setHome(h);
          setError("");
          if (!h.activity.idle) t = setTimeout(read, 1200);
        }
      } catch (e) {
        if (live) setError(String(e));
      }
    }
    void read();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [path, tick]);
  const close = () => setPanel(undefined);
  const open = (p: "agent" | "soul" | "home") => () => {
    reload();
    setPanel(p);
  };
  return (
    <>
      {layout({
        chat: <button type="button" className="btn primary" disabled={!home} onClick={() => (nav?.chat ? nav.chat(id) : setPanel("chat"))}>
          <ChatIcon size={16} />Chat
        </button>,
        status: <>
          {error && <p role="alert" className="tp-alert">{error} <button className="btn" onClick={reload}>Retry</button></p>}
          {!home && !error && <p className="tp-quiet" role="status">Opening profile…</p>}
          {notice && <p role="status" className="tp-note">{notice}</p>}
          <div ref={setAlerts} />
        </>,
        setup: home && <>
          <Line lead={<BoltIcon size={16} />} title="Runs on"
            value={[AI_NAMES[home.profile.agent.provider], home.profile.agent.model, home.profile.agent.effort].filter(Boolean).join(" · ")}
            onClick={open("agent")} />
          <Line lead={<BoardIcon size={16} />} title="Home board" value={home.homeBoard?.name ?? "None"} onClick={open("home")} />
          {page && mate && <Line lead={<StarIcon size={16} />} title="Main teammate on Chat"
            sub={mate.main ? "Your main teammate on Chat" : "Your first chat, on all boards"}
            right={!mate.main && <button className="btn" onClick={() => void makeMain(page, mate)}>Make main</button>} />}
        </>,
        knowledge: home && <>
          <Line lead={<FileTextIcon size={16} />} title="Its own instructions"
            sub={<span className="tp-preview">{(home.snapshot.soul.text.trim() || home.snapshot.boardSoul.text.trim()).split("\n", 1)[0] || "None yet."}</span>}
            onClick={open("soul")} />
          {mate && <Line lead={<ThoughtIcon size={16} />} title="What it keeps in mind" sub="From your chat, for every board" onClick={() => setPanel("rules")} />}
        </>,
        routines: home && <BotRoutines slug={slug} id={id} handle={home.profile.name} own stamp={tick + "/" + home.activity.cursor}
          alerts={hidden ? alerts : null}>{jobs}</BotRoutines>,
        more: home && <>
          {home.profile.agent.provider === "claude" && <AccountsLine onClick={onAccounts} />}
          <Line lead={<LockIcon size={16} />} title="Access and activity" value={home.activity.idle ? undefined : "Replying"} onClick={() => setPanel("access")} />
        </>,
      })}
      {panel === "rules" && mate && <ChatRulesDialog chat={mate} onClose={close} />}
      {home && panel === "access" && <Modal title="Access and activity" onClose={close}>
        <div className="bot-stack">
          <AccessList value={home.access} />
          <p>{home.activity.cursor} completed home turns · {home.activity.idle ? "Home chat idle" : "Replying"}</p>
          {nav && <button className="btn" onClick={() => { close(); nav.connections(); }}>Connections</button>}
        </div>
      </Modal>}
      {home && panel === "agent" && (
        <BotEditor
          slug={slug}
          existing={{ id, home }}
          ais={ais}
          onClose={() => {
            close();
            reload();
          }}
          saved={() => {
            close();
            setNotice("Profile saved. After an Agent change, your next message starts fresh with a handover.");
            reload();
            refreshTeam();
          }}
        />
      )}
      {home && panel === "chat" && <Chat slug={slug} id={id} home={home} reload={reload} onClose={close} />}
      {home && panel === "home" && (
        <HomeBoardSheet slug={slug} id={id} label={home.profile.label} now={home.homeBoard ?? null} onClose={close} onSaved={() => { reload(); refreshTeam(); }} />
      )}
      {home && panel === "soul" && (
        <Modal
          guardKind="changes"
          title={"Instructions only @" + home.profile.name + " gets"}
          onClose={() => {
            close();
            reload();
          }}
        >
          <div className="bot-stack">
            {(["soul", "boardSoul"] as const).map((page) => (
              <Notes key={page + home.snapshot[page].revision} page={page} note={home.snapshot[page]} path={path} savedShown={flashes[page].shown}
                saved={() => { flashes[page].flash(); reload(); }} />
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
