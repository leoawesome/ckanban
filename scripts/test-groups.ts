// The groups of `bun run test` (scripts/test.ts): each one runs to its end, also after another failed, and the last lines
// say how each went. The names of what failed are read from the output as it passes by.

export interface Group {
  name: string;
  cmd: string[];
  cwd: string;
  /** Where the results are printed: `bun test` writes them to stderr, cargo's test programs to stdout. */
  results: "stdout" | "stderr";
}
export type Outcome =
  | { name: string; state: "passed" }
  | { name: string; state: "failed"; code: number; failed: string[] }
  | { name: string; state: "not run"; why: string };

/** Names shown per group: the full list is in the output above. */
const SHOWN = 20;

/** Collects what failed from the output of `bun test` ("file: test") and `cargo test`, one line at a time. */
export function failureReader(): { line(text: string): void; names(): string[] } {
  const names = new Set<string>();
  let file = "";
  // After its last file bun prints the failures once more, without their files.
  let repeats = false;
  return {
    line(text) {
      const l = Bun.stripANSI(text).trimEnd();
      const header = /^(?:::group::)?(\S+\.test\.tsx?):$/.exec(l);
      if (header) file = header[1]!;
      else if (/^\d+ tests? failed:$/.test(l)) repeats = true;
      else if (l.startsWith("(fail) ")) {
        if (!repeats) names.add(`${file ? `${file}: ` : ""}${l.slice(7).replace(/ \[[\d.,]+ ?[mµun]?s\]$/, "")}`);
      } else if (l === "# Unhandled error between tests") names.add(file ? `${file}: didn't load` : "an error outside the tests");
      else {
        const rust = /^test (.+) \.\.\. FAILED$/.exec(l);
        if (rust) names.add(rust[1]!);
      }
    },
    names: () => [...names],
  };
}

/** Pass a stream on as it comes and give each line to `line`. */
function follow(from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream, line: (text: string) => void) {
  const reader = from.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  let last = Date.now();
  let open = true;
  const done = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      last = Date.now();
      await new Promise<void>((r) => to.write(value, () => r()));
      const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
      rest = lines.pop()!;
      lines.forEach(line);
    }
    if (rest) line(rest);
    open = false;
  })().catch(() => { open = false; });
  return {
    /** Read to the end; something a test left running may hold the stream open, so silence ends it too. */
    async end() {
      while (open && Date.now() - last < 1000) await Promise.race([done, Bun.sleep(100)]);
      if (open) void reader.cancel().catch(() => {});
    },
  };
}

/** Runs groups one after the other. `stop` (Ctrl+C) passes the signal to the running one; nothing starts after it. */
export function groupRunner() {
  let child: Bun.Subprocess | null = null;
  let stopped: NodeJS.Signals | null = null;
  const outcomes: Outcome[] = [];
  return {
    outcomes,
    stopped: () => stopped,
    stop(sig: NodeJS.Signals) {
      stopped ??= sig;
      child?.kill(sig);
    },
    async run(g: Group) {
      if (stopped) return;
      const read = failureReader();
      const toOut = g.results === "stdout";
      const p = Bun.spawn(g.cmd, { cwd: g.cwd, env: process.env, stdin: "inherit", stdout: toOut ? "pipe" : "inherit", stderr: toOut ? "inherit" : "pipe" });
      child = p;
      const output = follow((toOut ? p.stdout : p.stderr) as ReadableStream<Uint8Array>, toOut ? process.stdout : process.stderr, read.line);
      const code = await p.exited;
      child = null;
      if (stopped) return;
      await output.end();
      outcomes.push(code === 0 ? { name: g.name, state: "passed" } : { name: g.name, state: "failed", code, failed: read.names() });
    },
  };
}

export function summary(outcomes: Outcome[]): string {
  const lines = ["Test groups:"];
  for (const o of outcomes) {
    lines.push(`  ${o.state.padEnd(8)} ${o.name}${o.state === "not run" ? `: ${o.why}` : ""}`);
    if (o.state !== "failed") continue;
    const names = o.failed.length ? o.failed.slice(0, SHOWN) : ["no failing test named: see its output above"];
    if (o.failed.length > SHOWN) names.push(`and ${o.failed.length - SHOWN} more: see its output above`);
    for (const n of names) lines.push(`             ${n}`);
  }
  return `${lines.join("\n")}\n`;
}
