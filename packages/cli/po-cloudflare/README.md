# @agimon-ai/po-cloudflare

Cloudflare Workers host for Po, with one Durable Object per session. The package ships the built Worker, browser assets, container files, and `wrangler.jsonc`. Run `wrangler deploy --dry-run` with the configuration you intend to deploy. Compare the reported upload and gzip sizes with your account limits. A dry run does not verify startup or runtime memory use.

## Help lifecycle diagnostics

The Worker mounts Help for session diagnostics. It has no local package watcher, hot reload or host restart loop. A new bundle is deployed rather than restarted by Help. CLI reload readiness, retained generations, unresolved retirements, probation, quarantine and persistence health are not Worker restart signals. Durable Object eviction discards the in-memory host; the next request boots from persistent storage.

## Deploy a bearer-mode host

Use Node.js 24 or newer, npm, and a Cloudflare account with Workers deploy access and a configured HTTPS origin (`workers.dev` or your custom domain). This direct recipe is for a new, independently managed Worker only. Do not run it against a Worker managed by [Po Deploy](https://github.com/agimon-ai/po/blob/main/packages/cli/po-deploy/README.md) or its starter.

```bash
npm install @agimon-ai/po-cloudflare wrangler
cp node_modules/@agimon-ai/po-cloudflare/wrangler.jsonc .
```

Set `name`, `main` to `node_modules/@agimon-ai/po-cloudflare/dist/worker.js`, and `assets.directory` to `node_modules/@agimon-ai/po-cloudflare/dist/assets`. Preserve Worker-first assets, Durable Object bindings, and migration history. Set `PO_SELF_HOST_ORIGIN` for a custom public origin. Before deploying, create a private JSON file you own (mode `0600`), outside Git, containing only `PO_ATTACH_TOKEN`, `PO_PROVIDER_API_KEY`, and `PO_ORG_KEY_WRAP`. Set the model, HTTPS origin and absolute secrets path before running:

```bash
MODEL_ID='<openrouter-vendor/model>'
WORKER_URL='https://<your-worker>.<account-subdomain>.workers.dev'
SECRETS_FILE='/absolute/path/to/private-secrets.json'
npx wrangler deploy --secrets-file "$SECRETS_FILE" --var PO_DEFAULT_PROVIDER:openrouter --var PO_DEFAULT_MODEL:"$MODEL_ID" \
  --var PO_PROVIDER_BASE_URL:https://openrouter.ai/api/v1
curl -fsS "$WORKER_URL/healthz"
```

Use separate random values of at least 32 characters for the attach token and wrapping key (for example, generate each with `openssl rand -hex 32`). Keep the wrapping key stable to preserve access to stored provider credentials. Store secrets through Wrangler, not in Git or vars. Sign in at the deployed origin with the attach token. The owner cookie is HttpOnly, Secure, SameSite=Strict, with a seven-day ceiling. Failed sign-ins are rate limited. Use the [target validation checklist](https://github.com/agimon-ai/po/blob/main/docs/self-hosting.md#target-validation-status); sign-in and health alone are not acceptance.

If a create fails, inspect the account first. Retry only when the target is confirmed absent and the cause is fixed. If a Worker exists, stop and verify ownership and state before another write. On an ownership refusal with a managed Worker, stop and follow the [starter recovery guidance](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-cloudflare/README.md#updates-and-retained-data). Roll back code only if the previous build can read the current storage schema. Code rollback does not reverse migrations. Do not rename classes or delete namespaces to recover.

Scripts use `Authorization: Bearer <token>`; query-string tokens are refused. Session sockets use `/api/workspaces/<workspace-id>/sessions/<session-id>/ws`.

## Plugins and checkout builds

For a fresh personal deployment, run `PO_CLOUDFLARE_PERSONAL=1 pnpm --filter @agimon-ai/po-cloudflare build` after building workspace dependencies. This keeps Better Auth sign-in and sharing but excludes enterprise SSO, Puppeteer, and the Voice, Style System, Workflow and Log plugins. Security audit records and Worker diagnostics are separate from the Log plugin. Container execution is disabled; the workspace storage library remains. Runtime flags cannot restore these features. Rebuild without the variable for the full Worker. Do not switch an existing enterprise deployment to this profile.

The personal build uses the existing `ASSETS` binding for content-hashed translation catalogs, package prompts, skills and templates. Deploy the matching `dist/assets` with the Worker. Treat those packaged resources as public; do not include private prompts or secrets. No D1 setup is needed.

Optional image service: set `PO_SPLIT_IMAGES=1` alongside `PO_CLOUDFLARE_PERSONAL=1` when building. Deploy `wrangler.images.jsonc` first, then include `"services": [{ "binding": "PO_IMAGES", "service": "po-cloudflare-images" }]` in the main Wrangler configuration. Keep both Workers in the same account and use a unique matching service name per installation. The private image Worker accepts RPC only. Without the split flag, images are processed in the main Worker.

Optional provider service: set `PO_SPLIT_PROVIDERS=1` alongside `PO_CLOUDFLARE_PERSONAL=1`, independently of the image flag. Build both Workers together. Use `wrangler.providers.jsonc` for the private Worker and add `{ "binding": "PO_PROVIDERS", "service": "po-cloudflare-providers" }` to the main Worker's `services` array. Keep the service private and unique to this installation. It receives prompts and resolved per-request credentials over RPC, not the credential store or its wrapping key. Do not log requests. The main Worker still handles sign-in, sharing, auth resolution and payload hooks.

Optional Code Mode split: set `PO_SPLIT_CODEMODE=1` alongside `PO_CLOUDFLARE_PERSONAL=1`. Use `wrangler.codemode.jsonc` for a private Worker with no public route. Add `{ "name": "PO_CODEMODE", "class_name": "CodeModeObject", "script_name": "po-cloudflare-codemode" }` to the main Worker's `durable_objects.bindings` (not its migrations). Use a unique matching script name per installation. Each session object gets its own QuickJS object. Scripts and tool inputs and outputs cross private RPC, but the session retains permissions and approvals. Without the flag QuickJS runs locally.

To target the Workers Free upload limit, build all three splits together from the repository root:

```bash
PO_CLOUDFLARE_PERSONAL=1 PO_SPLIT_IMAGES=1 PO_SPLIT_PROVIDERS=1 PO_SPLIT_CODEMODE=1 pnpm --filter @agimon-ai/po-cloudflare build
```

Configure all three private bindings as described above. From `packages/cli/po-cloudflare`, check each Worker with `pnpm exec wrangler deploy --dry-run -c <config>` using the four matching Wrangler configs. Compare each gzip size separately with the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/). A dry run does not verify CPU time or [usage quotas](https://developers.cloudflare.com/workers/platform/pricing/). External model providers may charge separately.

The Plugins page activates curated layers already compiled into this Worker. Activation is owner-wide in bearer mode and org-wide on Po Cloud, using the host default preset. Workspace activation and downloading npm packages at runtime are not supported. Existing owners keep Team, Browser, Schedule and Workflow on the first upgrade. Changes affect new session boots; browser plugins update on the next page load.

For a smaller build from this repository, create a JSON array of admitted layer ids, for example `plugins.json` containing `["team", "calendar", "web-search"]`. An empty array keeps foundations, defaults and modes only. Unknown or unsupported layer ids fail the build. With no selection file, the stock build includes every admitted layer.

From the repository root, build workspace dependencies (including the Po CLI web builder) and `po-web` first. For paired offline delivery, configure the signer and revision below before building. For signed-in mode, configure the issuer and its secrets before deploying.

```bash
PO_PLUGIN_SELECTION=/absolute/path/plugins.json pnpm --filter @agimon-ai/po-cloudflare build
pnpm --dir packages/cli/po-cloudflare exec wrangler deploy
```

The same selection controls executable extension imports, catalog, prompts and browser plugin assets. Fixed Worker integration bridges remain compiled. Browser/shell bindings and credentials are still required where applicable. Deployment is a separate operator action.

## Signed browser delivery

A signed build provides `/pair`, `/sw.js`, and revision-specific verified assets. Pair from a key obtained through a trusted channel, not one inferred from the same untrusted page:

```bash
node -e "const m=require('@agimon-ai/po-cloudflare/dist/assets/bundle-manifest.json');console.log('https://<your-worker>/pair#s='+m.publicKey+'&r='+m.manifest.revision)"
```

Compare the public signer with the expected release key before opening the link. The fragment is not sent in normal HTTP requests, but the initial executable bootstrap still depends on trusted delivery. A signed manifest does not make that first page self-authenticating.

For your own build, supply an EC P-256 private key through `PO_BUNDLE_SIGNING_KEY_FILE` or `PO_BUNDLE_SIGNING_KEY`, keeping it outside Git. Revisions must increase; `PO_BUNDLE_REVISION` can set one explicitly. Retain the signer across updates. An unsigned build cannot update an already-paired verified cache, and a different signer needs explicit trust confirmation.

## Optional browser and shell capabilities

`PO_CLOUD_WEB=on` and the `BROWSER` binding enable public-page reads and a persistent browser. Sign-in handoff/Live View links go to the person, not the agent. Browser time is billed to your account and capped at 3,600 browser-seconds per UTC day and two persistent browsers per owner/org. Requests, redirects, and popups remain subject to outbound-host policy.

`PO_CLOUD_COMPUTER=on` enables experimental per-session Linux containers when the shipped `containers` block is enabled and points to `container/Dockerfile` relative to the shipped config. If you copied the config, adjust the path to `node_modules/@agimon-ai/po-cloudflare/container/Dockerfile`. Deploying builds that image with Docker. Containers start on demand, stop after five idle minutes or two hours, and are capped at 7,200 container-seconds per UTC day and two concurrent containers per owner/org. Container time is billable.

`/workspace` files persist in the session's storage; processes do not.

Container outbound HTTP(S) passes through the Worker. Private/IP/metadata destinations and the configured issuer zone are refused, redirects remain constrained, and authorization headers are removed. This is an execution boundary, not protection from the Cloudflare account or Worker operator.

## Issuer browser routes

With `PO_IDENTITY_ISSUER` and `PO_IDENTITY_JWT_KEY_WRAP` configured, this Worker serves the
issuer API and its `/api/auth/browser/` pages before workspace authorization. The URL advertised
by `POST /api/auth/device/code` opens `/api/auth/browser/device`, prompts for identity sign-in
when needed, and lets the person approve the code. The device then exchanges it at
`POST /api/auth/device/token` for an identity session cookie.

This works with either `PO_ATTACH_TOKEN` or `PO_CLOUD_MODE=signed-in`. It does not replace bearer
owner sign-in or grant workspace access in bearer mode. The issuer pages do not mount Node's
identity `/pair` flow; the signed browser delivery `/pair` above is separate. Hosted Po Cloud
continues to serve `/auth/sign-in` and `/api/owner/device` through `CloudWebGateway`, backed by
`PO_AUTH`.

## Signed-in organizations

Signed-in mode is explicit: set `PO_CLOUD_MODE=signed-in`, configure `PO_IDENTITY_ISSUER` and the issuer settings and secrets listed in `wrangler.jsonc` (including `PO_IDENTITY_JWT_KEY_WRAP`), and provide a separate high-entropy `PO_ORG_KEY_WRAP` secret. Keep the wrapping secret stable. Changing it without rewrapping stored data can make credentials unreadable. Partially configured OAuth providers fail startup rather than silently weakening authentication.

Po Cloud is **not operator-blind**. The operator controls the Worker and wrapping secret and can access cloud data and provider credentials. Encryption at rest does not protect against a compromised operator or running Worker.

Identity allocations determine accessible organizations, workspaces, and sessions; invented IDs are not admission. Device-signed calls require the identity token and a signed device request proof bound to the actual request, current membership/device epoch, audience, destination, and single-use nonce. Pinned issuer authority must be available; caller-supplied identity headers are not trusted. Supported cookie calls additionally require the selected `x-po-org` and current membership. Do not broaden that route allowlist to make a client work.

Provider and MCP credentials are sealed under independently generated data keys wrapped by the Worker secret. Signed-in sessions do not fall back to the operator's provider key. Never log plaintext keys, request bodies, or credential-bearing exception details.

The network object owns org coordination and directory state; workspace objects own workspace config and provider consent; session objects own session execution and storage. Account purge fences the org first and acknowledges its deletion job only after owned session deletions complete. Preserve tombstones and retry state so stale materialization cannot recreate deleted data.

## Federation and availability

Signed network rosters require trusted issuer and device authority. Coordinator mutations require quorum fencing and atomic effects; owner authorization alone cannot replace a committed voter set. Relay frames carry destination metadata and ciphertext, not relay-held channel keys. Destinations still verify signed device/host request proofs, delegated consent grants where required, current authority, and single-use replay protection after decryption.

Two voters require both votes. Losing quorum pauses coordinated service; it does not authorize a minority to elect itself. The model is crash-fault tolerant under bounded clocks, not Byzantine-safe. Persist nonce, fence, roster epoch, and tombstone state across eviction. Replay expiry is purged on admission writes rather than stealing the session scheduler's alarm.

For exact route and admission contracts, read the [cloud routing source](https://github.com/agimon-ai/po/blob/main/packages/cli/po-cloudflare/src/composition/cloudRouting.ts), [destination verifier](https://github.com/agimon-ai/po/blob/main/packages/cli/po-cloudflare/src/composition/federation.ts), and [network contract](https://github.com/agimon-ai/po/blob/main/packages/core/po-mesh/README.md).

The Worker mounts `@agimon-ai/po-network` only at session scope. Cloud list and read are caller-scoped, and send is immediate to an exact session ID. Durable `ask` and `reply` and the coordinator logbook are unsupported on Cloud. The Worker keeps its Durable Object alarms, replay storage, and event-owned `waitUntil` telemetry.

## Hosted marketplace agent resources

The hosted gateway admits plugin selection changes through the org owner. Pinned npm agent packages are SHA-512 verified before any selection is saved. Selected skills and agent Markdown are projected to that owner's sessions through a binding-only snapshot and read-only filesystem routes. No browser request chooses an org storage prefix or a resource path.

Cloud agent installation limits are 512 KiB compressed per package, 8 MiB expanded, 256 archive entries, 256 KiB per admitted text file, 4 MiB total selected archive-cache and resource content, and 8 MiB per owner-to-session snapshot. These are cloud installation limits, not public registry limits. Oversized packages must be split into smaller reviewed releases. Packages declaring or shipping hooks, MCP configuration or code-mode scripts are refused with a packaging error: prepare a skills-and-agents-only release. Desktop installation behavior is unchanged.

Agent directories are selected at session boot. Org selection changes reload open sessions through the existing idle reload path; busy sessions retain their current turn and reload after it settles. Changing a session's active domains still requires reopening it to refresh its agent directory selection. The separate signed-in engine mode uses a shared owner and does not admit hosted marketplace resources through this path.

## Development and verification

From this package, run `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test`. The tests use workerd through Wrangler. `pnpm local:self-host` and `pnpm local:cloud` run local harnesses with stub providers; `--keep` retains the harness and `PO_LOCAL_PORT` changes its port.

The local workerd RPC checks require at least 10 requests per second and p95 latency at or below 50 ms. These are regression limits for the local fixtures, not production latency guarantees. The SQL scale fixtures record rows read and written after each cursor completes.
Local tests verify Worker logic and contracts, not a live Cloudflare deployment or real-device integration.
