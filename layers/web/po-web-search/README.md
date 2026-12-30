# @agimon-ai/po-web-search

Search the web using the ChatGPT subscription sign-in that Po features share (Image generation, Web search, Voice). This is a port of Codex's standalone `web.run` tool. Credentials stay inside the Po host. No API-key fallback or automatic retries.

## Activation

`po init` defines the `web-search` layer in `~/.po/presets.yaml` and selects it in `copilot`. To use it in another preset, append `web-search` to its existing `layers`; do not register the package again.

Sign in to **OpenAI Codex** under Settings > Providers. Search entitlement and quota depend on your account. This uses the same private ChatGPT search endpoint as Codex (`backend-api/codex/alpha/search`), which may change without notice.

## Tool

In code mode the `web` namespace exposes one method per command (`web.search`, `images`, `open`, `click`, `find`, `screenshot`, `finance`, `weather`, `sports`, `time`, and `run` for several at once), each resolving to `{ text, sources }`, and the `web_run` tool is withdrawn from the model for that session. Without code mode `web_run` stays. `web_run` accepts the Codex search commands: `search_query`, `image_query`, `open`, `click`, `find`, `screenshot`, `finance`, `weather`, `sports`, `time`, and `response_length`. The schema is closed, so unknown fields are rejected before anything is sent.

Parent-authorized read-only forks can use only `web.search` and `web.open`. Pass a public HTTP(S) page URL, not a session reference id. Fork requests use the same host provider and access mode but never attach conversation excerpts.

Access defaults to cached results (no live page fetch). Set `PO_WEB_SEARCH_ACCESS` in the session environment to `cached`, `indexed`, or `live`. Any other value fails the call before a request is sent.

The tool description holds only the command reference. The rules for when to browse, citations, quote and word limits live in the `codemode-how-to-web-search` skill (`src/prompts/codemode-how-to-web-search/SKILL.md`), which the description tells the agent to load before its first call in a turn.

**Verify:** After signing in, run `await web.search([{ q: "Rust 2024 edition" }])` in Code Mode. Expect `{ text, sources }`; inspect the returned source URLs rather than treating tool availability as a successful search.

## What leaves Po

Every call sends the search commands the model wrote, the session id, a model id, and the access mode. When the active chat model is a ChatGPT (`openai-codex`) model, the call also sends a short excerpt of recent conversation: the last two user text messages and up to 4,000 characters of assistant text between them. Tool output, file contents, images, reasoning, and injected context are never sent. Sessions on other providers send no conversation text.

Search output is external, untrusted content that enters the model's context. Po's sandbox and approval layers still gate any action the model takes on it.

Sign-in, account, quota, and network failures are returned without retrying. Cancelling propagates the abort signal. The tool is not available inside the sandbox container, where host OAuth is not mounted.

## Structure and lifecycle

The generated server entry discovers the routed `webRun.server.ts` tool. The `poWeb` and `poNative` entries discover the matching `webRun.web.tsx` and `webRun.native.tsx` renderers and help guides. Tool execution uses the host's provider-neutral `webSearch` capability; extensions never receive tokens or headers. The host guards readiness and disposal, and refreshes existing OAuth credentials per call.

Portions are adapted from OpenAI Codex under Apache-2.0. See `NOTICE` and `licenses/`.

## Development

Run `pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-web-search` from the repository root.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
