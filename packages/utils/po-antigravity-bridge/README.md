# @agimon-ai/po-antigravity-bridge

Po harness provider and standalone Pi extension that runs Google's Antigravity CLI (`agy`) as a Pi model
provider through the Agent Client Protocol (ACP). It registers the
`antigravity-bridge` provider. It does not register a Po runtime extension, tool or
HTTP service. Po mounts `createPoAntigravityProvider` through its model registry,
checks the session token on each stream and releases sessions on disposal. The default
export remains the standalone Pi entry point.

Requires Node.js 24+ and the `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` peers (`^1.0.0`), plus `zod@^4.6.7`.

## Install from npm

```sh
pi install npm:@agimon-ai/po-antigravity-bridge@alpha
```

## Local install

From the repository root:

```sh
pnpm install
pnpm nx build @agimon-ai/po-antigravity-bridge
pi install ./packages/utils/po-antigravity-bridge
```

## Before first use

Install `agy` 1.5.10 or later and sign in once by running `agy`. The bridge reuses
that sign-in, whichever method made it (Google account, Gemini Enterprise or a GCP
project), and has no login flow of its own. Set `authMethod` only to force one ACP
method: the bridge then sends it on every start, and a method that differs from the
stored sign-in opens a browser login that replaces it. For the Gemini API key
method, set `"authMethod": "gemini-api-key"` and export `GEMINI_API_KEY` before
starting Pi.

Select `antigravity-bridge/default` to use the model Antigravity picks. Gemini 4,
Gemini Pro Orchestrator, and Gemini 3.8 Flash models are listed at startup so you
can select them in the picker or use their IDs for subagents before the first
turn. Once connected, the bridge refreshes the list from your Antigravity
account and caches it in `~/.pi/agent/antigravity-bridge/catalog-v1.json` for the
standard `agy` profile so restarts resolve previously discovered models before
spawning `agy`. Pi's thinking level selects Antigravity's thinking level when
offered.

If an already-open session is stuck on a non-seed model before the cache exists,
run one working turn on any standard-profile Antigravity model (such as
`antigravity-bridge/default` or a seeded Gemini model) to populate the cache and
reopen the session, or list that model ID under `models` in
`~/.pi/agent/antigravity-bridge.json` before reopening.

## How tools work

Pi keeps ownership of tools. The bridge serves Pi's tools to Antigravity from a
loopback MCP server (`127.0.0.1`, random port, random bearer token) and allows
Antigravity's permission prompts only for those tools. When Antigravity calls one,
the Pi turn ends with that tool call, Pi runs it, and the result returns into the
same Antigravity turn.

The bridge runs `agy` from its own home, `~/.pi/agent/antigravity-bridge`, as a
`pi-bridge` agent whose only built-in tool is `read_file`. Antigravity needs it to
show images from Pi tool results (it saves them as files) and to watch videos;
subagents, commands and file writes are gone, so work runs through Pi's tools.
These `read_file` reads still bypass Pi. Your global Antigravity rules, skills and
MCP servers do not load in Pi sessions. A sign-in kept in an
`antigravity-oauth-token` file is copied into that home; a keychain sign-in needs
nothing. Each session's files are deleted when it ends.

Setting `args` replaces all of this with plain `agy` and its built-in tools. Then
writes and commands are refused, a refusal ends Antigravity's turn, and a turn
that launches a native subagent is continued with a reminder to finish the work
itself.

## Limits

- Standalone Pi keeps one dedicated `agy acp` process per session. On a Po Node host, admitted conversations in the same workspace and canonical folder share a parent process when the standard launch profile, sign-in home, and spawn environment match. Custom launches stay dedicated. A missing or stale Po admission cannot borrow another conversation's process.
- Each conversation still owns its ACP session and MCP route. History changes or a changed tool list open a new ACP session and send history as labelled text, not replayed tool calls. `--process-per-session` remains enabled, so `agy` can still spawn workers. On `agy` 1.5.28, a two-session live probe used about 20% less process-tree RSS during overlapping tool waits; it did not show a latency improvement.
- The catalog defaults to a 200,000-token window and 32,000 output tokens before ACP connects.
  Live `usage_update.used` is occupancy. A full `usage_update.size` window triggers bounded overflow recovery
  on the next prompt. It does not raise configured limits.
- Prompt usage is additive: input, output, cached reads and writes. Neon thought tokens are a subset of output.
  The tool-turn context gauge is not another billed prompt. When usage is absent, no spend is inferred.
- `PO_NEON_HOST_CACHE=1 pnpm exec vitest run test/hostCache.live.test.ts` uses your sign-in and sends up to
  eight synthetic ACP prompts through the Po test host by default, including Plan entry and exit.
  Add one flag to change the scenario: `PO_NEON_FIXED_50=1` (50 fixed-mode prompts),
  `PO_NEON_REORDER=1` (six prompts alternating tool order), or `PO_NEON_COMPACT_BEFORE_PLAN=1`
  (eight prompts plus one summary). Separately, `PO_NEON_DIRECT_CACHE=1` runs six direct ACP prompts
  without Po or MCP. These are live calls. Use one scenario at a time.
- Reordering unchanged tools retains the open session. Changes to declarations or which tool wins
  an MCP name collision still require a new session. A reused session does not guarantee cached reads.
- Cost estimates use [Gemini API list prices](https://ai.google.dev/gemini-api/docs/pricing#gemini-helium)
  for Helium, Neon, Hydrogen, Argon and Orchestrator (Neon/Argon). Other models default to zero.
  Override rates per model with `cost` in `models`. Antigravity reports usage when
  its prompt ends, so a long tool loop adds its cost on the final Pi turn.
- In a manual observation, `agy` 1.5.13 ran requested parallel tool calls one at a time, so each Pi turn
  usually carries one call.

## Configuration

- Global: `~/.pi/agent/antigravity-bridge.json`
- Project: `.pi/antigravity-bridge.json`, whose keys override the global file

```json
{
  "command": "agy",
  "contextWindow": 200000,
  "maxTokens": 32000,
  "cancelTimeoutMs": 15000,
  "idleTimeoutMs": 600000,
  "models": [{ "id": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen", "contextWindow": 1000000 }]
}
```

`models` adds entries before Antigravity reports its list and sets their limits.
`cancelTimeoutMs` bounds how long a cancelled turn can take to stop. A stuck turn retires its shared parent from new work while healthy siblings finish. A transport failure or a drain deadline can still interrupt every conversation on that parent; uncertain work is not automatically replayed.
`idleTimeoutMs` closes an inactive ACP session. Po can keep an unborrowed parent warm for up to one minute, and host shutdown or reload closes it.

Set `ANTIGRAVITY_BRIDGE_DEBUG=1` to send diagnostics to the log sink (service
`po-antigravity-bridge`).

## Live check

`PO_ANTIGRAVITY_SMOKE=1 pnpm nx test @agimon-ai/po-antigravity-bridge` also runs
a short test against the real `agy` with your sign-in. It sends a few prompts.
