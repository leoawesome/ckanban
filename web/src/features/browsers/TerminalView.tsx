import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { shellSocketUrl } from "../../lib/api";
import { KEY_ROW, keyToInput, withCtrl } from "./termKeys";
import { useMedia } from "../../hooks/usePhone";
import { THEME_EVENT } from "../../app/theme";

function themeFromCss(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    background: v("--surface"),
    foreground: v("--text"),
    cursor: v("--accent"),
    cursorAccent: v("--surface"),
    selectionBackground: v("--accent-soft"),
    selectionForeground: v("--text"),
  };
}

type State = "connecting" | "open" | "exited" | "closed";

/**
 * xterm.js wired over a WebSocket to the shell of the board folder, or with `ticket` of that ticket's copy of it.
 * Binary frames are output; JSON text frames are control. Unmounting only disconnects: the shell keeps running on the
 * server, and connecting again replays its recent output.
 */
export function TerminalView({ slug, ticket = null, active, focusSignal = 0, restartSignal, command, onCommandSent }: {
  slug: string;
  ticket?: string | null;
  active: boolean;
  /** Put the keyboard in the terminal; changes for each request. */
  focusSignal?: number;
  restartSignal: number;
  command: { text: string; n: number } | null;
  /** Called once the command was typed into the shell, so it isn't replayed on remount. */
  onCommandSent?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const ws = useRef<WebSocket | null>(null);
  const [state, setState] = useState<State>("connecting");
  const [attempt, setAttempt] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  // Auto-reconnect with backoff (1s, 2s, 4s… up to 30s) after the socket drops.
  const retries = useRef(0);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  // Command waiting for the shell to be connected (sent once, then cleared).
  const pendingCommand = useRef<{ text: string; n: number } | null>(null);
  const sentCommand = useRef<number | null>(null);
  const inputRef = useRef<(data: string) => void>(() => {});

  // Touch screens: a row of Esc, Tab, Ctrl and arrows (a phone keyboard has none). Ctrl applies to the next key typed.
  const touch = useMedia("(pointer: coarse)");
  const [ctrl, setCtrl] = useState(false);
  const ctrlRef = useRef(false);
  ctrlRef.current = ctrl;

  const send = (msg: unknown) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(msg));
  };

  // One xterm instance for the component's lifetime.
  useEffect(() => {
    const t = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "Menlo, monospace",
      fontSize: 12,
      cursorBlink: true,
      scrollback: 5000,
      macOptionIsMeta: true,
      theme: themeFromCss(),
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current!);
    term.current = t;
    fit.current = f;
    try {
      f.fit();
    } catch {}

    const input = (data: string) => {
      // Without a connection any key connects at once instead of waiting for the next try.
      if (stateRef.current === "closed") {
        retries.current = 0;
        setAttempt((n) => n + 1);
      }
      // An exited shell restarts on any key.
      else if (stateRef.current === "exited") send({ type: "restart" });
      else if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
        send({ type: "input", data: withCtrl(data) });
      } else send({ type: "input", data });
    };
    inputRef.current = input;
    const onData = t.onData(input);
    // Shift+Enter sends ESC CR so Claude Code inserts a newline instead of submitting.
    t.attachCustomKeyEventHandler((ev) => {
      const data = keyToInput(ev);
      if (data === undefined) return true;
      if (data) input(data);
      ev.preventDefault();
      return false;
    });
    const onResize = t.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    const ro = new ResizeObserver(() => {
      if (host.current?.offsetParent) {
        try {
          f.fit();
        } catch {}
      }
    });
    ro.observe(host.current!);
    const onScheme = () => (t.options.theme = themeFromCss());
    window.addEventListener(THEME_EVENT, onScheme);
    return () => {
      onData.dispose();
      onResize.dispose();
      ro.disconnect();
      window.removeEventListener(THEME_EVENT, onScheme);
      t.dispose();
    };
  }, []);

  // (Re)connect. The server replays recent output, so start from a clean screen.
  useEffect(() => {
    const t = term.current!;
    t.reset();
    setState("connecting");
    const sock = new WebSocket(shellSocketUrl(slug, t.cols, t.rows, ticket));
    sock.binaryType = "arraybuffer";
    ws.current = sock;
    sock.onopen = () => {
      retries.current = 0;
      setRetryIn(null);
      setState("open");
    };
    sock.onmessage = (e) => {
      if (typeof e.data !== "string") {
        t.write(new Uint8Array(e.data as ArrayBuffer));
        return;
      }
      let msg: any;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === "reset") {
        t.reset();
        setState("open");
      } else if (msg.type === "exit") {
        t.write(`\r\n\x1b[2m[shell exited${msg.code != null ? ` with code ${msg.code}` : ""}, press any key to restart]\x1b[0m\r\n`);
        setState("exited");
      } else if (msg.type === "error") {
        t.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
      }
    };
    sock.onclose = () => {
      // Also after an exit: a board that restarts stops its shells, says so, and only then is gone.
      if (ws.current === sock) setState("closed");
    };
    return () => {
      ws.current = null;
      sock.close();
    };
  }, [slug, ticket, attempt]);

  useEffect(() => {
    if (state !== "closed") return;
    const delay = Math.min(30_000, 1000 * 2 ** retries.current);
    setRetryIn(Math.round(delay / 1000));
    const t = setTimeout(() => {
      retries.current += 1;
      setAttempt((n) => n + 1);
    }, delay);
    return () => clearTimeout(t);
  }, [state]);

  // Run a requested command once the shell is live. Ctrl+U clears anything half-typed first.
  useEffect(() => {
    if (command && command.n !== sentCommand.current) pendingCommand.current = command;
    const c = pendingCommand.current;
    if (!c || state !== "open") return;
    // Give the replay of recent output a moment so the command shows after the prompt.
    const t = setTimeout(() => {
      send({ type: "input", data: `\x15${c.text}\r` });
      sentCommand.current = c.n;
      pendingCommand.current = null;
      onCommandSent?.();
      term.current?.focus();
    }, 250);
    return () => clearTimeout(t);
  }, [command?.n, state]);

  useEffect(() => {
    if (!restartSignal) return;
    if (ws.current?.readyState === WebSocket.OPEN) send({ type: "restart" });
    else setAttempt((n) => n + 1);
    term.current?.focus();
  }, [restartSignal]);

  // Hidden panes have no size: refit when shown again. The keyboard moves in only when asked (focusSignal), so showing
  // another folder's terminal (a ticket switch) never takes it from the ticket panel.
  useEffect(() => {
    if (!active) return;
    requestAnimationFrame(() => {
      try {
        fit.current?.fit();
      } catch {}
    });
  }, [active]);
  useEffect(() => {
    if (!focusSignal) return;
    requestAnimationFrame(() => {
      try {
        fit.current?.fit();
      } catch {}
      term.current?.focus();
    });
  }, [focusSignal]);

  // Pressing a row key keeps the keyboard up: the press doesn't take focus from the terminal.
  const keep = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault();
  return (
    <div className={`terminal-view${touch ? " keys" : ""}`}>
      <div ref={host} className="terminal-host" />
      {/* Before the keys: on touch it takes a place of its own above them, on a computer it floats over the terminal. */}
      {state === "closed" && (
        <div className="terminal-banner" role="status">
          Disconnected from the shell.{retryIn !== null && ` Reconnecting in ${retryIn}s…`}{" "}
          <button className="link-btn" onClick={() => { retries.current = 0; setAttempt((n) => n + 1); }}>Reconnect now</button>
        </div>
      )}
      {touch && (
        <div className="term-keys" role="toolbar" aria-label="Terminal keys">
          {KEY_ROW.slice(0, 2).map((k) => (
            <button key={k.label} className="term-key" aria-label={k.aria} onPointerDown={keep} onMouseDown={keep} onClick={() => inputRef.current(k.data)}>{k.label}</button>
          ))}
          <button className={`term-key${ctrl ? " on" : ""}`} aria-pressed={ctrl} aria-label="Control: applies to the next key you type"
            onPointerDown={keep} onMouseDown={keep} onClick={() => { setCtrl((c) => !c); term.current?.focus(); }}>Ctrl</button>
          {KEY_ROW.slice(2).map((k) => (
            <button key={k.label} className="term-key" aria-label={k.aria} onPointerDown={keep} onMouseDown={keep} onClick={() => inputRef.current(k.data)}>{k.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
