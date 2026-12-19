import { useEffect, useId, useRef, useState } from "react";
import { api, copy, safeHref, type AgentStatus, type Connection, type ConnectionsState, type McpAddInput, type McpConfig, type McpServer, type McpState, type McpTransport, type Pass } from "../../lib/api";
import { openSignIn } from "./passConnect";
import { AddConnectionForm, ConnectionRow, signInConnection } from "./ConnectionList";
import { ConnectionPage } from "./ConnectionPage";
import { claudeOwnLine, ownFor } from "./connectionText";
import { useBackEntry } from "../../app/backEntry";
import { canLogin, CLAUDE_AI_CONNECTORS, shortName } from "./claudeSignIn";
import { PasteRedirect } from "./PasteRedirect";

export { canLogin };
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ChevronRightIcon, CloseIcon, CopyIcon, PlugIcon, PlusIcon, TerminalIcon } from "../../components/icons";
import { EmptyState, FormError, LoadState, SecretInput } from "../../components/formParts";
import { tabKeys } from "../../lib/tabKeys";
import { usePhone } from "../../hooks/usePhone";
import { Modal, useFormDirty } from "../../components/Modal";
import { timeAgo } from "../../lib/time";
import { useNow } from "../../hooks/useNow";
import { machine } from "../../lib/host";

const SCOPE_LABEL: Record<McpServer["scope"], string> = {
  user: "user", local: "local", project: "project", "claude.ai": "claude.ai", board: "board", other: "other",
};

/** Quotes one word for a POSIX shell (only when needed). */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Quotes args for the edit form's single "Arguments" line (inverse of splitArgs). */
function joinArgs(args: string[]): string {
  return args.map((a) => (/^[^\s"'\\]+$/.test(a) ? a : `"${a.replace(/(["\\])/g, "\\$1")}"`)).join(" ");
}

/** Splits an argument line like a shell would for quotes, without running anything. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"])*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(line)); ) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]);
  return out;
}

const SCOPE_HELP: Record<McpServer["scope"], string> = {
  // A getter: the computer's name is known only once the page has loaded.
  get user() { return `On for all projects: every Claude session on this ${machine()} can use it.`; },
  local: "Set up by hand for your home folder only. Change it in Claude Code there.",
  project: "Set up in a settings file in a project folder. Change it in that file.",
  "claude.ai": "A claude.ai connector. Add or remove it in claude.ai, Settings, Connectors.",
  board: "Only on the boards named here: only their Claude runs can use it.",
  other: "Comes from a plugin or other settings. Change it where it was set up.",
};

/** Shown once after any change: runs already going keep the tools they started with. */
const CHANGES_APPLY = "Changes apply to Claude runs that start from now on.";

type BoardRef = { slug: string; name: string };

/** The board a board-only tool's Edit / Remove / move acts on: this board if it has it, else the first one. */
const targetBoard = (s: McpServer, board: BoardRef | null | undefined) =>
  (board && s.boards.some((b) => b.slug === board.slug) ? board.slug : s.boards[0]?.slug) ?? "";

const looksLikeTty = (err: string | null | undefined) => !!err && /terminal|tty|stdin|interactive/i.test(err);


/** One status badge in plain words: [label, tone]. */
export function statusBadge(s: McpServer): [string, string] {
  if (s.login?.state === "waiting") return ["Signing in…", "blocked"];
  if (s.login?.state === "failed" && s.status !== "connected") return ["Not signed in", "failed"];
  switch (s.status) {
    case "connected": return ["Connected", "ok"];
    case "needs_auth": return ["Not signed in", "blocked"];
    case "failed": return [canLogin(s) ? "Can't connect" : "Won't start", "failed"];
    case "pending": return ["Waiting for your approval", "stopped"];
    default: return ["Unknown", "stopped"];
  }
}

/** Belongs in "Needs attention": broken, or one of your own servers that isn't connected yet. */
export function needsAttention(s: McpServer): boolean {
  return s.attention || s.login?.state === "failed" || (s.scope !== "claude.ai" && s.status !== "connected" && s.status !== "pending");
}

/**
 * The Connections window (mockup a): one list of ckanban connections that every AI and the automations can use, with
 * Claude's own connectors folded below it (Claude only, with Share with every AI), and the Keys tab. A row's
 * "Who can use it" opens that connection's page (ConnectionPage.tsx); on a phone it is its own screen.
 */
export function ConnectionsDialog(props: ConnectionsProps) {
  // All local state, including pending config requests, belongs to one board.
  return <BoardConnections key={props.board?.slug} {...props} />;
}

type ConnectionsProps = {
  dirtyRef?: React.Ref<boolean>;
  state: McpState | null;
  /** The board the window was opened from: its keys come first in the Keys tab. */
  board?: BoardRef | null;
  /** Bumps when the board's connections, passes or automations changed (integration.updated). */
  refreshKey?: number;
  onClose: () => void;
  /** Opens the board's terminal and runs the command there. Missing when there's no terminal (no profile). */
  onRunInTerminal?: (command: string) => void;
};

type Edit = {
  name: string;
  scope: McpServer["scope"];
  board?: string;
  target: string;
  transport: McpServer["transport"];
  config?: McpConfig;
  error?: string;
};

function BoardConnections({ state, refreshKey = 0, onClose, onRunInTerminal, board: thisBoard, dirtyRef }: ConnectionsProps) {
  const [tab, setTab] = useState<"connections" | "keys">("connections");
  const [adding, setAdding] = useState(false);
  const [addingClaude, setAddingClaude] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "remove" | "logout"; server: McpServer } | null>(null);
  const [showIdle, setShowIdle] = useState(false);
  const [editing, setEditing] = useState<Edit | null>(null);
  // Command to show with a Copy button when there is no terminal to run it in.
  const [manual, setManual] = useState<{ server: string; command: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // Server whose command / URL was just copied (the phone Copy button says "Copied").
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
  // The board's keys (Keys tab).
  const [board, setBoard] = useState<{ passes: Pass[]; automations: number } | null>(null);
  const [removePass, setRemovePass] = useState<Pass | null>(null);
  // ckanban's connections, Claude's own (shareable or not), the boards and the AIs.
  const [conns, setConns] = useState<ConnectionsState | null>(null);
  const [connsErr, setConnsErr] = useState<string | null>(null);
  // The connection whose page is open.
  const [page, setPage] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A Claude tool was added, edited or removed: say once that running Claude sessions keep what they had.
  const [changed, setChanged] = useState(false);
  // Tabs opened on a Sign in click, waiting for the sign-in link (opened in the click so it isn't blocked as a popup).
  // `seen`: the server reported the sign-in as started, so its end without a link means the tab isn't needed.
  const signInTabs = useRef(new Map<string, { win: Window | null; seen: boolean }>());
  useNow();
  const loadBoard = () => api.passes().then(setBoard).catch(() => {});
  const loadConns = () => api.connections().then((c) => { setConns(c); setConnsErr(null); }, (e) => setConnsErr(e.message));
  useEffect(() => { loadBoard(); loadConns(); }, [refreshKey]);
  // Claude's own list changed (mcp.updated): which of them can be shared, or already are, may have too.
  useEffect(() => { if (state?.checkedAt) loadConns(); }, [state?.checkedAt]);
  const passes = board?.passes ?? [];
  const servers = state?.servers ?? [];
  const phone = usePhone();

  // Point each waiting tab at its sign-in link once the server has it; close it if the sign-in ended without one.
  useEffect(() => {
    for (const [name, t] of signInTabs.current) {
      const login = servers.find((x) => x.name === name)?.login;
      if (login?.state === "waiting" && login.url) {
        signInTabs.current.delete(name);
        try {
          openSignIn(t.win, login.url);
        } catch (e: any) {
          setErr(e.message);
        }
      } else if (login?.state === "waiting") t.seen = true;
      else if (t.seen) {
        signInTabs.current.delete(name);
        t.win?.close();
      }
    }
  }, [state]);

  const act = async (key: string, fn: () => Promise<unknown>, changes = false) => {
    setBusy(key);
    setErr(null);
    try {
      await fn();
      if (changes) setChanged(true);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  };

  const signIn = (s: McpServer) => {
    signInTabs.current.get(s.name)?.win?.close();
    const t = { win: window.open("about:blank", "_blank"), seen: false };
    // The sign-in page must not be able to steer the board's tab.
    if (t.win) t.win.opener = null;
    signInTabs.current.set(s.name, t);
    act(`login:${s.name}`, async () => {
      try {
        await api.mcpLogin(s.name);
      } catch (e) {
        if (signInTabs.current.get(s.name) === t) signInTabs.current.delete(s.name);
        t.win?.close();
        throw e;
      }
    });
  };
  const cancelSignIn = (s: McpServer) => act(`cancel:${s.name}`, () => api.mcpCancelLogin(s.name));

  /** The board's own sign-in for a ckanban connection (also "Sign in again", which asks for full access). */
  const connSignIn = (c: Connection) => act(`conn:${c.id}`, async () => {
    setNote(null);
    await signInConnection(c);
    setNote(`Approve the board in the tab that just opened. ${c.name} shows Connected when you are done.`);
  });

  /** Share with every AI: a ckanban connection made from one of Claude's own, then its sign-in. */
  const share = (s: McpServer) => {
    // Opened in the click, before the wait, so the browser doesn't block it as a popup.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    act(`share:${s.name}`, async () => {
      setNote(null);
      let made: Connection | null = null;
      try {
        made = await api.addConnection({ fromClaude: s.name });
        if (made.kind === "mcp" && made.status !== "connected") {
          openSignIn(tab, (await api.connectionSignIn(made.id)).url);
          setNote(`Sign in to ${made.name} in the tab that just opened. Every AI you allow can use it once you are done.`);
        } else {
          tab?.close();
          setNote(`${made.name} is in your connections now.`);
        }
      } catch (e: any) {
        tab?.close();
        if (e?.code === "no_registration") {
          if (made) await api.deleteConnection(made.id).catch(() => {});
          throw new Error(`${shortName(s)} can't be shared with other AIs: it only lets in apps it already knows.`);
        }
        throw e;
      } finally {
        await loadConns();
      }
    });
  };

  const run = (server: string, command: string) => {
    if (onRunInTerminal) onRunInTerminal(command);
    else {
      setCopied(false);
      setManual({ server, command });
    }
  };
  // Same folder as the Connections list (home), so local servers resolve the same way.
  const loginCommand = (s: McpServer) => `cd ~ && claude mcp login ${shellQuote(s.name)}`;
  const runServer = (s: McpServer) => act(`run:${s.name}`, async () => {
    const cfg = await api.mcpConfig(s.name).catch(() => null);
    const line = cfg?.commandLine ?? (s.target && !s.target.includes("***") ? s.target : null);
    run(s.name, line ? `cd ~ && ${line}` : `claude mcp get ${shellQuote(s.name)}`);
  });
  const editBoard = (s: McpServer) => s.scope === "board" ? targetBoard(s, thisBoard) : undefined;
  const matches = (edit: Edit, s: McpServer) => edit.name === s.name && edit.scope === s.scope &&
    edit.board === editBoard(s) && edit.target === s.target && edit.transport === s.transport;
  // Forget removed or retargeted edits before rendering, even while hidden or still loading.
  if (editing && !servers.some((s) => matches(editing, s))) setEditing(null);

  const startEdit = async (s: McpServer) => {
    const board = editBoard(s);
    if (board === "") return;
    const request: Edit = { name: s.name, scope: s.scope, board, target: s.target, transport: s.transport };
    setAddingClaude(false);
    setErr(null);
    setEditing(request);
    // Only the exact request still selected may install its result, even after remove and re-add.
    try {
      const config = await api.mcpConfig(s.name, board);
      if (config.name !== s.name || config.scope !== s.scope || (config.board && config.board !== board)) {
        throw new Error("This tool changed. Refresh and try again.");
      }
      setEditing((current) => current === request ? { ...request, config } : current);
    } catch (e: any) {
      setEditing((current) => current === request ? { ...request, error: e.message } : current);
    }
  };

  // Claude's own (Claude only). Tools an old board kept ("board") are programs every AI on that board gets: listed with
  // the connections. "Needs attention" first, then connected; claude.ai connectors never set up stay folded away.
  const claudeOwn = servers.filter((s) => s.scope !== "board");
  const boardPrograms = servers.filter((s) => s.scope === "board");
  const attention = claudeOwn.filter(needsAttention);
  const connected = claudeOwn.filter((s) => !needsAttention(s) && (s.status === "connected" || s.scope !== "claude.ai"));
  const idle = claudeOwn.filter((s) => !needsAttention(s) && s.status !== "connected" && s.scope === "claude.ai");

  const terminalButton = (label: string, onClick: () => void, key?: string) => (
    <button className="btn small" disabled={!!key && busy === key} onClick={onClick}>
      {onRunInTerminal ? <TerminalIcon size={12} /> : <CopyIcon size={12} />} {onRunInTerminal ? label : "Show command"}
    </button>
  );

  const details = (text: string) => (
    <details className="mcp-details">
      <summary>Details</summary>
      <pre>{text}</pre>
    </details>
  );

  const card = (s: McpServer) => {
    const edit = editing && matches(editing, s) ? editing : null;
    const [label, tone] = statusBadge(s);
    const login = s.login;
    const waiting = login?.state === "waiting";
    const loginFailed = login?.state === "failed";
    const failed = s.status === "failed";
    const stdio = !canLogin(s);
    const signingIn = busy === `login:${s.name}`;
    const info = SCOPE_HELP[s.scope];
    const own = s.scope === "user" || s.scope === "board";
    const reach = s.scope === "board" ? `Only ${s.boards.map((b) => b.name).join(", ")}` : s.scope === "user" ? "All projects" : null;
    // Claude's own: shared already (a connection covers it), can't be shared (why), or Share with every AI.
    const ownInfo = s.scope === "board" ? undefined : ownFor(conns?.claude, s.name);
    const shareLine = claudeOwnLine(ownInfo, conns?.connections ?? []);
    const canShare = !!ownInfo?.shareable && !ownInfo.sharedAs;
    const signInButton = (text: string, primary: boolean) => (
      <button className={`btn small${primary ? " primary" : ""}`} disabled={signingIn} onClick={() => signIn(s)}>
        {signingIn ? "Starting…" : text}
      </button>
    );
    const signInShown = canLogin(s) && !waiting;
    // A claude.ai connector that works needs no sign-in button on its row (Manage on claude.ai is under Address).
    const signInButtonShown = signInShown && !(s.scope === "claude.ai" && s.status === "connected");
    return (
      <div key={s.name} className="conn-card">
        <div className="conn-top">
          <div className="conn-title">
            <span className="conn-name" title={info}>{shortName(s)}</span>
            <span className={`badge ${tone}`}>{label}</span>
            {s.scope === "claude.ai" && <span className="badge stopped" title={SCOPE_HELP["claude.ai"]}>claude.ai</span>}
            {reach && <span className={`badge reach${s.scope === "board" ? " board" : ""}`} title={info}>{reach}</span>}
          </div>
          <div className="conn-actions">
            {canShare && (
              <button className="btn small" disabled={busy === `share:${s.name}`} onClick={() => share(s)}>
                {busy === `share:${s.name}` ? "Sharing…" : "Share with every AI"}
              </button>
            )}
            {signInButtonShown && (s.status === "connected" ? signInButton("Sign in again", false) : signInButton("Sign in", false))}
            {canLogin(s) && s.scope !== "claude.ai" && !waiting && s.status === "connected" && (
              <button className="btn small" onClick={() => setConfirm({ kind: "logout", server: s })}>Log out</button>
            )}
            {own && (
              <>
                <button className="btn small" disabled={editBoard(s) === "" || !!(edit && !edit.config && !edit.error)} onClick={() => edit?.config ? setEditing(null) : startEdit(s)}>
                  {edit?.config ? "Close" : "Edit"}
                </button>
                <button className="btn small ghost danger" onClick={() => setConfirm({ kind: "remove", server: s })}>Remove</button>
              </>
            )}
            {!own && s.scope !== "claude.ai" && (
              <span className="muted small mcp-managed" title={SCOPE_HELP[s.scope]}>Set up outside the board</span>
            )}
          </div>
        </div>
        {shareLine && <span className={shareLine.kind === "why" ? "cx-why small" : "muted small"}>{shareLine.text}</span>}
        {(s.target || s.scope === "claude.ai") && (
          <details className="conn-details">
            <summary>{s.target ? (stdio ? "Command" : "Address") : "Details"}</summary>
            {s.target && (
              <div className="mcp-target-row">
                <span className="mcp-target" title={s.target}>{s.target}</span>
                {!s.target.includes("***") && (
                  <button className="icon-btn tiny mcp-copy" aria-label={`Copy ${s.name} ${stdio ? "command" : "address"}`} title="Copy"
                    onClick={async () => { await copy(s.target); setCopiedTarget(s.name); }}>
                    <CopyIcon size={12} /><span className="mcp-copy-label">{copiedTarget === s.name ? "Copied" : "Copy"}</span>
                  </button>
                )}
              </div>
            )}
            {s.scope === "claude.ai" && (
              <a className="link-btn small" href={CLAUDE_AI_CONNECTORS} target="_blank" rel="noreferrer">Manage on claude.ai</a>
            )}
          </details>
        )}
        {s.leftover && (
          <div className="mcp-help">
            <div className="mcp-help-text">Moved, but the old copy couldn't be removed: {s.leftover}</div>
            <div className="mcp-help-actions">
              <button className="btn small" disabled={busy === `retry:${s.name}`} onClick={() => act(`retry:${s.name}`, () => api.mcpRetryMove(s.name), true)}>
                {busy === `retry:${s.name}` ? "Trying…" : "Try again"}
              </button>
            </div>
          </div>
        )}
        {waiting && login && (login.claudeAi
          ? (
            <div className="mcp-help info">
              <div className="mcp-help-text">
                {shortName(s)} is a claude.ai connector, so you sign in on claude.ai.{" "}
                {login.url ? "A claude.ai tab opened. New Claude chats can use it once you're done." : <><span className="spinner" /> Getting the claude.ai link…</>}
              </div>
              <div className="mcp-help-actions">
                {safeHref(login.url) && <a className="btn small" href={safeHref(login.url)} target="_blank" rel="noreferrer">Open claude.ai again</a>}
                <button className="btn small ghost" onClick={() => cancelSignIn(s)}>Done</button>
              </div>
            </div>
          ) : (
            <div className="mcp-help info">
              <div className="mcp-help-text">
                <span className="spinner" />{" "}
                {login.url ? "A sign-in page opened in a new tab. Finish there and this card updates by itself." : "Starting the sign-in…"}
              </div>
              <div className="mcp-help-actions">
                {safeHref(login.url) && <a className="btn small" href={safeHref(login.url)} target="_blank" rel="noreferrer">Open the sign-in page again</a>}
                <button className="btn small ghost" onClick={() => cancelSignIn(s)}>Cancel</button>
              </div>
              {login.canPaste && login.url && <PasteRedirect name={s.name} />}
            </div>
          ))}
        {loginFailed && (
          <div className="mcp-help">
            <div className="mcp-help-text">
              {looksLikeTty(login?.error)
                ? <><b>Sign-in needs a terminal here.</b> Sign in from the terminal and follow the prompts; this card updates by itself afterwards.</>
                : <><b>Sign-in didn't finish.</b> {s.status === "connected" ? "Try again." : "Claude can't use it until you sign in. Try again, or sign in from the terminal to see what goes wrong."}</>}
            </div>
            <div className="mcp-help-actions">
              {signInButton("Try again", true)}
              {terminalButton("Sign in in terminal", () => run(s.name, loginCommand(s)))}
              <button className="btn small ghost" onClick={() => cancelSignIn(s)}>Dismiss</button>
            </div>
            {login?.error && details(login.error)}
          </div>
        )}
        {failed && !loginFailed && !waiting && (
          <div className="mcp-help">
            <div className="mcp-help-text">
              {stdio
                ? <><b>The tool stops right after it starts.</b> Run it in the terminal to see why (a missing program, key or package).</>
                : <><b>Couldn't reach the tool.</b> Try again, or sign in again if it worked before.</>}
            </div>
            <div className="mcp-help-actions">
              {stdio ? terminalButton("Run in terminal", () => runServer(s), `run:${s.name}`) : signInButton("Sign in again", false)}
              <button className="btn small ghost" disabled={busy === `recheck:${s.name}`}
                onClick={() => act(`recheck:${s.name}`, () => api.mcpRecheck(s.name))}>
                {busy === `recheck:${s.name}` ? "Checking…" : "Try again"}
              </button>
            </div>
            {s.message && details(s.message)}
          </div>
        )}
        {!failed && !loginFailed && !waiting && s.message && s.status !== "needs_auth" && s.status !== "pending" && <div className="mcp-msg">{s.message}</div>}
        {manual?.server === s.name && (
          <div className="mcp-manual">
            <span className="muted small">Run this in a terminal:</span>
            <code>{manual.command}</code>
            <button className="btn small" onClick={async () => { await copy(manual.command); setCopied(true); }}>
              {copied ? "Copied!" : "Copy"}
            </button>
          </div>
        )}
        <FormError>{edit?.error}</FormError>
        {edit?.config && (
          <AddServerForm active={active} initial={edit.config} editBoard={edit.board}
            onAdded={() => { setEditing((current) => current === edit ? null : current); setChanged(true); }} onCancel={() => setEditing(null)} />
        )}
      </div>
    );
  };

  // Keys saved per board: this board's first, then the others by name.
  const boardKeys = passes.filter((p) => !!p.board && p.kind === "key");
  const keyBoards = [...new Set(boardKeys.map((p) => p.board!))].sort((a, b) =>
    (a === thisBoard?.slug ? -1 : b === thisBoard?.slug ? 1 : 0) || (boardKeys.find((p) => p.board === a)?.boardName ?? a).localeCompare(boardKeys.find((p) => p.board === b)?.boardName ?? b));
  const keyRow = (p: Pass) => (
    <div key={p.id} className="conn-card">
      <div className="conn-top">
        <div className="conn-title">
          <span className="conn-name">{p.name}</span>
          <code className="muted small">${p.envName}</code>
        </div>
        <div className="conn-actions">
          <span className="muted small">Saved {timeAgo(p.savedAt ?? p.createdAt)}</span>
          <button className="btn small ghost danger" onClick={() => setRemovePass(p)}>Delete</button>
        </div>
      </div>
      <span className="muted small">
        {p.usedByNames?.length ? `Used by ${p.usedByNames.length === 1 ? "the automation" : "the automations"} ${p.usedByNames.join(", ")}, and by this board's runs.` : "This board's runs get it under this name."}
      </span>
    </div>
  );

  const refresh = () => act("refresh", async () => { await api.mcpRefresh(); await Promise.all([loadBoard(), loadConns()]); });
  const tabIds = useId();
  const TABS = ["connections", "keys"] as const;
  const list = conns?.connections ?? [];
  const open = page ? list.find((c) => c.id === page) ?? null : null;
  // Phone: Back from a connection's page goes to the list first (the window's own entry closes it after that).
  useBackEntry(phone && !!open, () => setPage(null));
  const addButton = (
    <button className="btn small primary icon-label" onClick={() => { setAdding(true); setNote(null); }}><PlusIcon size={14} aria-hidden /> Add connection</button>
  );

  const pageOpen = !!(open && conns);
  const active = !pageOpen && tab === "connections";
  return (
    <Modal dirtyRef={dirtyRef} title={pageOpen ? open!.name : "Connections"} onClose={onClose} wide bare={pageOpen} className="cx-modal">
      {pageOpen && (
        <>
          <ConnectionPage key={open!.id} c={open!} state={conns!} onBack={() => setPage(null)} onSignIn={connSignIn} signingIn={busy === `conn:${open!.id}`}
            onChanged={async (c) => { if (!c) setPage(null); await loadConns(); }} />
          {note && <div className="mcp-msg info cx-page-note">{note}</div>}
          {err && <FormError className="cx-page-note">{err}</FormError>}
        </>
      )}
      {/* Keep drafts and their Modal dirty registrations alive through detail and tab changes.
          React 18 passes inert through as a string attribute. */}
      <div className="form mcp" hidden={pageOpen} {...(pageOpen && { inert: "" })}>
        <div className="tabs conn-tabs" role="tablist" aria-label="Connections" onKeyDown={tabKeys(TABS, tab, setTab, `${tabIds}-tab-`)}>
          {TABS.map((t) => (
            <button key={t} role="tab" id={`${tabIds}-tab-${t}`} aria-controls={`${tabIds}-panel-${t}`} aria-selected={tab === t} tabIndex={tab === t ? 0 : -1}
              className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "connections" ? "Connections" : "Keys"}
            </button>
          ))}
        </div>
        <FormError>{err}</FormError>
        <div className="conn-panel" role="tabpanel" id={`${tabIds}-panel-connections`} aria-labelledby={`${tabIds}-tab-connections`}
          hidden={tab !== "connections"} {...(tab !== "connections" && { inert: "" })}>
            <span className="muted small">Sign in once here. Every AI on your boards (Claude, Codex, Gemini, Grok) and your automations can use these.</span>
            <div className="mcp-toolbar cx-toolbar">
              {!adding && addButton}
              <div className="spacer" />
              <span className="muted small mcp-toolbar-text">
                {state?.checking ? <><span className="spinner" /> Checking…</> : state?.checkedAt ? `Checked ${timeAgo(state.checkedAt)}.` : ""}
              </span>
              <button className="btn small" disabled={!!state?.checking} onClick={refresh}>Refresh</button>
            </div>
            {note && <div className="mcp-msg info">{note}</div>}
            {adding && <AddConnectionForm active={active} onDone={(msg) => { setAdding(false); setNote(msg); loadConns(); }} onCancel={() => setAdding(false)} />}
            {!conns && <LoadState error={connsErr} onRetry={() => void loadConns()} className="conn-loading" />}
            {conns && !list.length && !boardPrograms.length && !adding && (
              <EmptyState icon={<PlugIcon size={20} />} title="No connections yet" actions={addButton}>
                Add a service like Notion or Linear once, and every AI you allow can use it. Or share one of Claude's own below.
              </EmptyState>
            )}
            {(list.length > 0 || boardPrograms.length > 0) && (
              <div className="conn-section" role="list" aria-label="Your connections">
                {list.map((c) => (
                  <div role="listitem" key={c.id}>
                    <ConnectionRow c={c} onOpen={() => { setNote(null); setErr(null); setPage(c.id); }} onSignIn={() => connSignIn(c)} signingIn={busy === `conn:${c.id}`} />
                  </div>
                ))}
                {boardPrograms.map(card)}
              </div>
            )}

            <details className="cx-own">
              <summary>
                <ChevronRightIcon size={14} className="cx-own-chev" aria-hidden />
                <span>Claude's own · {attention.length + connected.length}</span>
                <span className="badge cx-only">Claude only</span>
                {attention.length > 0 && <span className="conn-count" aria-label={`${attention.length} need attention`}>{attention.length}</span>}
              </summary>
              <p className="muted small">These come from your claude.ai account and Claude Code, so other AIs can't use them. Share one to let every AI use it, or add and remove them in claude.ai, Settings, Connectors.</p>
              {changed && <div className="mcp-msg info">{CHANGES_APPLY}</div>}
              {state?.error && <div className="banner error mcp-banner">{state.error}</div>}
              {!state && <LoadState onRetry={refresh} className="conn-loading" />}
              {state && !claudeOwn.length && state.checking && !state.checkedAt && (
                <div className="muted">Checking Claude's tools takes a little while…</div>
              )}
              {attention.length > 0 && <div className="conn-section"><div className="inbox-board">Needs attention</div>{attention.map(card)}</div>}
              {connected.length > 0 && <div className="conn-section">{connected.map(card)}</div>}
              {idle.length > 0 && (
                <div className="conn-section">
                  <button className="link-btn small" onClick={() => setShowIdle((v) => !v)} aria-expanded={showIdle}>
                    {showIdle ? "Hide" : "Show"} {idle.length} more claude.ai connector{idle.length === 1 ? "" : "s"} not connected
                  </button>
                  {showIdle && idle.map(card)}
                </div>
              )}
              {state && state.unparsed.length > 0 && (
                <div className="conn-section">
                  <div className="inbox-board">Couldn't read these lines</div>
                  <pre className="mcp-raw">{state.unparsed.join("\n")}</pre>
                </div>
              )}
              {addingClaude
                ? <AddServerForm active={active} onAdded={() => { setAddingClaude(false); setChanged(true); }} onCancel={() => setAddingClaude(false)} />
                : <button className="link-btn small cx-add-claude" onClick={() => { setEditing(null); setAddingClaude(true); }}>+ Add a tool for Claude only</button>}
            </details>
            <AgentsSection />
        </div>
        <div className="conn-panel" role="tabpanel" id={`${tabIds}-panel-keys`} aria-labelledby={`${tabIds}-tab-keys`}
          hidden={tab !== "keys"} {...(tab !== "keys" && { inert: "" })}>
            <span className="muted small">
              Keys you saved when a teammate asked for them. They are saved on this {machine()} only, for one board: the runs on that board get each one under its name, without seeing it. Delete one and new runs no longer get it.
            </span>
            {!board && <LoadState onRetry={() => void loadBoard()} className="conn-loading" />}
            {board && !boardKeys.length && <div className="muted">No keys saved yet. When a teammate needs one, it asks in the ticket's chat with a key box.</div>}
            {keyBoards.map((slug) => (
              <div key={slug} className="conn-section">
                <div className="inbox-board">{slug === thisBoard?.slug ? "This board" : boardKeys.find((p) => p.board === slug)?.boardName ?? slug}</div>
                {boardKeys.filter((p) => p.board === slug).map(keyRow)}
              </div>
            ))}
        </div>
      </div>
      {removePass && (
        <ConfirmDialog title={`Delete the key ${removePass.name}?`} confirmLabel="Delete" busyLabel="Deleting…"
          onCancel={() => setRemovePass(null)}
          onConfirm={async () => {
            await api.deletePass(removePass.id);
            setRemovePass(null);
            await loadBoard();
          }}>
          <p>The board forgets this key. New runs no longer get ${removePass.envName}; a run already going keeps it until it ends. Anywhere a teammate already put it (a settings file, a GitHub secret) stays as it is.{removePass.usedBy ? ` ${removePass.usedBy} automation${removePass.usedBy === 1 ? "" : "s"} using it will wait until you add it again.` : ""}</p>
        </ConfirmDialog>
      )}
      {confirm && (
        <ConfirmDialog
          title={confirm.kind === "remove" ? `Remove ${confirm.server.name}?` : `Log out of ${confirm.server.name}?`}
          confirmLabel={confirm.kind === "remove" ? "Remove" : "Log out"}
          busyLabel={confirm.kind === "remove" ? "Removing…" : "Logging out…"}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const s = confirm.server;
            if (confirm.kind === "remove") await api.mcpRemove(s.name, s.scope === "board" ? targetBoard(s, thisBoard) : undefined);
            else await api.mcpLogout(s.name);
            if (confirm.kind === "remove") setChanged(true);
            setConfirm(null);
          }}
        >
          {confirm.kind === "remove"
            ? confirm.server.scope === "board"
              ? <p>{(() => {
                  const slug = targetBoard(confirm.server, thisBoard);
                  const name = confirm.server.boards.find((b) => b.slug === slug)?.name ?? slug;
                  return `Runs on ${name} won't have it anymore.${confirm.server.boards.length > 1 ? " Other boards keep theirs." : ""}`;
                })()}</p>
              : <p>Claude won't have it in any project anymore, on the board or in the terminal.</p>
            : <p>Clears the saved sign-in. Claude can't use this tool until you sign in again.</p>}
        </ConfirmDialog>
      )}
    </Modal>
  );
}

/** Registers `ckanban mcp` with Claude Code and Codex so they can create and manage tickets here. */
function AgentsSection() {
  const [agents, setAgents] = useState<AgentStatus[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.agents().then(setAgents, (e) => setErr(e.message));
  }, []);

  const act = async (a: AgentStatus, install: boolean) => {
    setBusy(a.id);
    setErr(null);
    try {
      setAgents(await (install ? api.agentInstall(a.id) : api.agentUninstall(a.id)));
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mcp-section">
      <div className="inbox-board">Use this board from Claude Code / Codex</div>
      <span className="muted small">
        Gives them the board's own tool, so you can ask them things like "find what's left to do in this repo and put it on my board".
      </span>
      <FormError>{err}</FormError>
      {!agents && !err && <div className="muted small"><span className="spinner" /> Checking…</div>}
      {agents?.map((a) => {
        const [label, tone] = !a.installed ? ["Not added", "stopped"] : a.current ? ["Added", "ok"] : ["Old command", "blocked"];
        return (
          <div key={a.id} className="mcp-item">
            <div className="mcp-row">
              <div className="mcp-main">
                <div className="mcp-name">
                  <span>{a.label}</span>
                  <span className={`badge ${tone}`}>{label}</span>
                  {!a.available && <span className="badge stopped" title={`${a.id} isn't on PATH`}>not installed</span>}
                </div>
                {a.command && <span className="mcp-target" title={a.command}>{a.command}</span>}
                {a.installed && !a.current && <div className="mcp-msg">Points at another ckanban install. Click Update to use this one.</div>}
              </div>
              <div className="mcp-actions">
                {(!a.installed || !a.current) && (
                  <button className="btn small" disabled={busy === a.id} onClick={() => act(a, true)}>
                    {busy === a.id ? "Adding…" : a.installed ? "Update" : "Add"}
                  </button>
                )}
                {a.installed && (
                  <button className="btn small ghost danger" disabled={busy === a.id} onClick={() => act(a, false)}>Remove</button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

type Pair = { k: string; v: string };

/**
 * Add or edit a tool. `board`: the board the window belongs to, for the "Only this board" choice (adding only).
 * `editBoard`: editing a board-only tool, saved back to that board's tools.
 */
function AddServerForm({ active, onAdded, initial, onCancel, board, editBoard }: {
  active: boolean; onAdded: () => void; initial?: McpConfig; onCancel?: () => void; board?: BoardRef | null; editBoard?: string;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? "stdio");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [args, setArgs] = useState(joinArgs(initial?.args ?? []));
  const [url, setUrl] = useState(initial?.url ?? "");
  const [pairs, setPairs] = useState<Pair[]>(
    initial?.transport === "stdio" ? (initial.env ?? []).map((e) => ({ k: e.key, v: e.value }))
      : (initial?.headers ?? []).map((h) => ({ k: h.name, v: h.value })));
  const [onlyHere, setOnlyHere] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stdio = transport === "stdio";
  const [opened] = useState(() => JSON.stringify([name, transport, command, args, url, pairs]));
  useFormDirty(!busy && JSON.stringify([name, transport, command, args, url, pairs]) !== opened);
  // An error is about what was submitted: drop it once the form changes.
  useEffect(() => setErr(null), [name, transport, command, args, url, pairs]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const filled = pairs.filter((p) => p.k.trim() || p.v);
    const target = initial ? editBoard : onlyHere && board ? board.slug : undefined;
    const input: McpAddInput = stdio
      ? { name: name.trim(), transport, command: command.trim(), args: splitArgs(args), env: filled.map((p) => ({ key: p.k.trim(), value: p.v })) }
      : { name: name.trim(), transport, url: url.trim(), headers: filled.map((p) => ({ name: p.k.trim(), value: p.v })) };
    if (target) input.board = target;
    setBusy(true);
    setErr(null);
    try {
      if (initial) await api.mcpUpdate(initial.name, input);
      else await api.mcpAdd(input);
      onAdded();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const setPair = (i: number, patch: Partial<Pair>) => setPairs((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  return (
    <form className="mcp-add" onSubmit={submit}>
      <div className="row two">
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="github" spellCheck={false} autoFocus autoCapitalize="off" autoCorrect="off" />
        </label>
        <div className="field">
          <div className="field-label">How it runs</div>
          <div className="segmented" role="radiogroup" aria-label="How it runs">
            {/* A web address is HTTP; an older SSE tool being edited keeps SSE. */}
            {([["stdio", `A command on this ${machine()}`], [initial?.transport === "sse" ? "sse" : "http", "A web address"]] as const).map(([t, label]) => (
              <button key={t} type="button" role="radio" aria-checked={transport === t} className={transport === t ? "on" : ""}
                onClick={() => { if (transport !== t) { setTransport(t); setPairs([]); } }}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {stdio ? (
        <div className="row two">
          <label>
            Command
            <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
          </label>
          <label>
            Arguments
            <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder='-y @modelcontextprotocol/server-github' spellCheck={false} autoCapitalize="off" autoCorrect="off" />
          </label>
        </div>
      ) : (
        <label>
          Address
          <input type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        </label>
      )}
      <div className="field">
        <div className="field-row">
          <span className="field-label">{stdio ? "Environment variables" : "Headers"}</span>
          <button type="button" className="link-btn small" onClick={() => setPairs((ps) => [...ps, { k: "", v: "" }])}>
            + Add {stdio ? "variable" : "header"}
          </button>
        </div>
        {pairs.map((p, i) => (
          <div key={i} className="mcp-pair">
            <input value={p.k} onChange={(e) => setPair(i, { k: e.target.value })} placeholder={stdio ? "API_KEY" : "Authorization"}
              aria-label={stdio ? "Variable name" : "Header name"} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
            <SecretInput key={String(active)} value={p.v} onChange={(e) => setPair(i, { v: e.target.value })} placeholder="value" aria-label="Value" />
            <button type="button" className="icon-btn" aria-label="Remove" onClick={() => setPairs((ps) => ps.filter((_, j) => j !== i))}><CloseIcon /></button>
          </div>
        ))}
        {!stdio && <span className="muted small">If it needs a sign-in, click Sign in once it shows up.</span>}
      </div>
      {!initial && board && (
        <div className="field">
          <div className="field-label">Where Claude can use it</div>
          <div className="segmented" role="radiogroup" aria-label="Where Claude can use it">
            <button type="button" role="radio" aria-checked={!onlyHere} className={!onlyHere ? "on" : ""} onClick={() => setOnlyHere(false)}>All projects</button>
            <button type="button" role="radio" aria-checked={onlyHere} className={onlyHere ? "on" : ""} onClick={() => setOnlyHere(true)}>Only this board ({board.name})</button>
          </div>
          <span className="muted small">Other projects won't load it, so they don't pay for it on every message.</span>
        </div>
      )}
      <FormError>{err}</FormError>
      <div className="form-actions">
        {onCancel && <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>}
        <button type="submit" className="btn primary" disabled={busy || !name.trim() || (stdio ? !command.trim() : !url.trim())}>
          {initial ? (busy ? "Saving…" : "Save changes") : busy ? "Adding…" : "Add tool"}
        </button>
      </div>
    </form>
  );
}
