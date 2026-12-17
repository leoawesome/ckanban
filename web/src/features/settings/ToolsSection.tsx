// Board settings → claude.ai tools: artifacts on or off, and which claude.ai connectors this board's runs get.
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Group, Row, SwitchRow } from "./settingsParts";
import type { BoardForm } from "./useBoardForm";

const MODES = ["all", "none", "some"] as const;

export function ToolsSection({ f }: { f: BoardForm }) {
  // Signed-in claude.ai connectors the board sees now (Connections list); null while loading.
  const [connectors, setConnectors] = useState<string[] | null>(null);
  useEffect(() => {
    api.mcp().then((s) => setConnectors(s.servers
      .filter((x) => x.scope === "claude.ai" && x.status === "connected")
      .map((x) => x.name.replace(/^claude\.ai /, ""))
      .sort((a, b) => a.localeCompare(b)))).catch(() => setConnectors([]));
  }, []);
  const keep = f.keepConnectors;
  return (
    <Group title="claude.ai">
      <SwitchRow label="Artifacts" checked={f.artifacts} onChange={f.setArtifacts}
        help="Teammates can publish, read and update claude.ai artifacts. Messages with an artifact link always can." />
      <Row stack label="Connectors" help="Fewer connectors make every run cheaper.">
        {(ids) => <>
          <div className="segmented bset-seg" role="group" aria-labelledby={ids.label}>
            {MODES.map((m) => (
              <button key={m} type="button" className={f.connectorMode === m ? "on" : ""} aria-pressed={f.connectorMode === m} onClick={() => f.setConnectorMode(m)}>
                {m === "all" ? "All" : m === "none" ? "None" : "Only these"}
              </button>
            ))}
          </div>
          {f.connectorMode === "some" && (connectors === null
            ? <span className="bset-row-help">Looking for your connectors…</span>
            : connectors.length === 0
              ? <div className="connectors-empty">No claude.ai connectors found right now. Your saved choice stays as it is.</div>
              : <div className="bset-checks">
                {connectors.map((c) => (
                  <label key={c}>
                    <input type="checkbox" checked={keep.includes(c)}
                      onChange={(e) => f.setKeepConnectors(e.target.checked ? [...keep, c] : keep.filter((k) => k !== c))} />
                    <span>{c}</span>
                  </label>
                ))}
              </div>)}
        </>}
      </Row>
    </Group>
  );
}
