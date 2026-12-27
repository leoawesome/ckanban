# remote_agents

AI agents elsewhere (first Grok, through xAI's remote MCP tool) use the board's MCP tools at
`https://<Cloudflare address>/mcp` with a key of their own. Contract: `contracts/api.md` "Remote agents".

- `mod.rs`: the store. `<data>/remote-agents.json` (0600) keeps each agent's id, name, the SHA-256 of its key (never
  the key), addedAt, lastUsedAt and its count of tool calls; `<data>/remote-agents/<id>.jsonl` its log, one line per
  tool call, moved aside past 4 MB and read from the end a page at a time. Also the failed-attempt limit per client
  address, the MCP sessions, and the revoke signal that ends an agent's requests in progress. File writes run on the
  blocking pool, one at a time.
- `api.rs`: `GET/POST /api/remote-agents`, `DELETE /api/remote-agents/:id`, `GET /api/remote-agents/:id/log`; user
  only (runs, huddle helpers, quick chats and other programs refused), wired in `board_mode.rs`.
- `stop.rs`: what a revoked agent still had under way on the boards is cancelled.
- `endpoint.rs`: `/mcp`. `cf_gate.rs` sends exactly `/mcp` and `/mcp/...` here before its Cloudflare login check; a
  valid key is needed on every request, and nothing here reaches another route. The tools run through
  `crate::mcp::handle_message` with `Ctx::for_remote`: they call the board's API from the daemon with the agent's name
  (`x-ckanban-agent`) and none of the caller's headers, so the board treats the agent like a program that isn't the
  user, and shows what it made as the agent's. The share port (`src/share/gate.rs`) has no `/mcp` and refuses every
  request with an agent's header.
