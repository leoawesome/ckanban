import { useCallback, useState, useEffect, useContext } from "react";
import { Modal, useFormDirty } from "../../components/Modal";
import { aiHere, GetAi } from "../joining/GetAi";
import { useProviders } from "../../hooks/useProviders";
import { ConnectBox } from "../connections/ConnectBox";
import { KeysBox } from "../connections/KeysBox";
import { api, subscribe, type TeamAi, type SessionEntry } from "../../lib/api";
import { AI_NAMES } from "../../lib/models";
import { RunsOnPicker, type RunsOn } from "./RunsOnSheet";
import { openAvatarEditor } from "../avatar/AvatarEditor";
import { TeammateAvatar } from "./Team";
import { Line } from "./TeammatePage";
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
  const load = async () => setGallery((await api.teammateGallery(slug)).ais);
  const old = existing?.home.profile;
  const [label, setLabel] = useState(old?.label ?? ""),
    [name, setName] = useState(old?.name ?? ""),
    [does, setDoes] = useState(old?.does ?? "");
  const [agent, setAgent] = useState<RunsOn>(
    old?.agent ?? { provider: ais?.find((a) => a.ready)?.id ?? "claude", model: null, effort: null },
  );
  const [look, setLook] = useState(true),
    [memory, setMemory] = useState(true),
    [soul, setSoul] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [created, setCreated] = useState("");
  const { error, busy, run } = useAction();
  const profile = { name: name.trim() || label.trim().toLowerCase().replace(/\s+/g, "-"), label: label.trim(), does, agent };
  const path = homePath(slug, existing?.id);
  useEffect(() => {
    if (!initial) void run(load);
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
          id = (
            await post<{ id: string }>(path + "/create", {
              profile,
              revision,
              routines: { look: { enabled: look }, memory: { enabled: memory } },
            })
          ).id;
          setCreated(id);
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
          : !!(soul || name || label || does))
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
              Changing Agent starts a fresh session with a short handover from this board. Home chat, Soul and Memory stay
              with {label}. New work and schedules following this teammate use the new Agent across boards. Active work and other
              chats keep theirs.
            </p>
            <button className="btn" onClick={() => setPreview(undefined)}>
              Back to settings
            </button>
          </>
        ) : created ? (
          <p>Teammate created. Soul hasn’t been confirmed. Retry or close and check Soul.</p>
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
                  Soul
                  <textarea rows={3} className="tp-field" value={soul} onChange={(e) => setSoul(e.target.value)} />
                </label>
                <label>
                  <input type="checkbox" checked={look} onChange={(e) => setLook(e.target.checked)} /> Look around
                </label>
                <label>
                  <input type="checkbox" checked={memory} onChange={(e) => setMemory(e.target.checked)} /> Memory upkeep
                </label>
                <small>Both use your AI plan after your first chat. Settings apply across boards.</small>
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="btn primary" disabled={busy || !profile.label} onClick={save}>
          {created ? "Retry Soul" : old ? (preview ? "Save Agent" : "Preview access") : "Add teammate"}
        </button>
      </div>
    </Modal>
  );
}

type History = { changes: (Note & { kind: string; at: number })[]; next: string | null };
function Notes({ path, page, note, saved }: { path: string; page: Page; note: Note; saved: () => void }) {
  const [text, setText] = useState(note.text),
    [history, setHistory] = useState<History>();
  const { run, busy, error } = useAction();
  useFormDirty(text !== note.text);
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
        {page.startsWith("board") ? "This board only" : "All boards"}
        <textarea className="tp-field" rows={5} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="bot-actions">
        <button className="btn primary" disabled={busy || text === note.text} onClick={() => write("edit")}>
          Save
        </button>
        <button className="btn" disabled={busy} onClick={() => load()}>
          History
        </button>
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
              disabled={busy || text !== note.text || note.revision - c.revision >= 20}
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
                const reply = await post<{ accountBlock?: unknown }>(homePath(slug, id) + "/message", { text });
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

export function BotProfile({ slug, id, ais, refreshTeam }: Target & { ais: TeamAi[] | null; refreshTeam: () => void }) {
  const path = homePath(slug, id);
  const nav = useContext(BotNavigation);
  const [home, setHome] = useState<Home>(),
    [error, setError] = useState(""),
    [tick, setTick] = useState(0);
  const [panel, setPanel] = useState<"agent" | "chat" | "soul" | "memory">(),
    [notice, setNotice] = useState("");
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
  if (error && !home)
    return (
      <p role="alert">
        {error}{" "}
        <button className="btn" onClick={reload}>
          Retry
        </button>
      </p>
    );
  if (!home) return <p>Opening profile…</p>;
  const { profile: p, snapshot: s } = home;
  const close = () => setPanel(undefined);
  return (
    <div className="bot-stack">
      <section className="bot-card">
        <div className="tp-ln">
          <button type="button" className="btn ghost" aria-label={"Change face for " + p.label} title="Change face" onClick={() => openAvatarEditor(id)}><TeammateAvatar name={id} size={40} /></button>
          <div className="tp-ln-n">
            <h3 className="tp-title">{p.label}</h3>
            <small>@{p.name} · All boards · Only you</small>
          </div>
          <button className="btn primary" onClick={() => setPanel("chat")}>
            Chat
          </button>
        </div>
        {error && (
          <p role="alert">
            {error}{" "}
            <button className="btn" onClick={reload}>
              Retry
            </button>
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        <Line
          title="Agent"
          sub={[AI_NAMES[p.agent.provider], p.agent.model, p.agent.effort].filter(Boolean).join(" · ")}
          onClick={() => {
            reload();
            setPanel("agent");
          }}
        />
        <Line
          title="Soul"
          sub={s.soul.text.slice(0, 90) || "Who I am and how I work"}
          onClick={() => {
            reload();
            setPanel("soul");
          }}
        />
        <Line
          title="Memory"
          sub={"Personal preferences and notes for " + slug}
          onClick={() => {
            reload();
            setPanel("memory");
          }}
        />
      </section>
      <BotRoutines key={tick + "/" + home.activity.cursor} slug={slug} id={id} refresh={reload} />
      <details>
        <summary>Access and activity</summary>
        <AccessList value={home.access} />
        <p>
          {home.activity.cursor} completed home turns · {home.activity.idle ? "Home chat idle" : "Replying"}
        </p>
        {nav && (
          <button className="btn" onClick={nav.connections}>
            Connections
          </button>
        )}
      </details>
      {panel === "agent" && (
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
            setNotice("Profile saved. Agent changes start a new session with a handover on your next message.");
            reload();
            refreshTeam();
          }}
        />
      )}
      {panel === "chat" && <Chat slug={slug} id={id} home={home} reload={reload} onClose={close} />}
      {(panel === "memory" || panel === "soul") && (
        <Modal
          guardKind="changes"
          title={p.label + " · " + (panel === "memory" ? "Memory" : "Soul")}
          onClose={() => {
            close();
            reload();
          }}
        >
          <div className="bot-stack">
            {([panel, panel === "memory" ? "boardMemory" : "boardSoul"] as Page[]).map((page) => (
              <Notes key={page + s[page].revision} page={page} note={s[page]} path={path} saved={reload} />
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}
