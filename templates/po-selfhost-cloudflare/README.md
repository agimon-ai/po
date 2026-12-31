# Po on Cloudflare Workers

**Have a Cloudflare account?** [Plan and deploy a fresh Worker](#plan-and-deploy-a-fresh-worker). You need a Workers plan that fits the bundle below, an API token, and a model provider key.

**No account yet?** [Validate locally](#validate-locally) without credentials. Cloudflare supports [temporary deployments you can claim later](https://developers.cloudflare.com/workers/platform/claim-deployments/), including Durable Objects. This starter requires a permanent account ID and API token. It does not implement the temporary account flow. Never share a claim URL: anyone with the link can claim the account.
This standalone starter installs a fresh, single-owner Po host from `@agimon-ai/po-cloudflare@0.0.2-alpha.69`. Alchemy runs the pinned Wrangler deploy command with the package's unmodified configuration, preserving Worker-first assets and the five SQLite Durable Object migrations (`v1` through `v5`). Do not use it to adopt a Worker, switch deployers, or import existing Po data.

**Bundle size note:** With the pinned Po package above and Wrangler `4.150.0`, the dry run measured about 27 MiB uncompressed and 5.94 MiB gzip. This exceeds the 3 MiB compressed Free-plan limit and is below the 64 MiB uncompressed limit. Check both [limits](https://developers.cloudflare.com/workers/platform/limits/#worker-size) and startup quotas for your account. For the packaged deploy CLI, see [Po Deploy](../../packages/cli/po-deploy/README.md); do not switch deployers on an existing installation.

## Validate locally

From this directory on Linux or macOS with Node.js 24.11.1 or newer:

```sh
npm ci
npm test
npm run dry-run
```

These checks require no Cloudflare account, provider key, or public ingress. Preserve the package lockfile. Do not use `--no-bundle`: the released Worker needs its dynamically loaded modules.

## Plan and deploy a fresh Worker

Planning needs both IDs (32 lowercase hex characters), the action, and a model ID. It does not contact Cloudflare or read secrets after `npm ci`, which may need registry access. The provider defaults to `openrouter`. **Generate the installation ID only once**, then record and reuse it. The Worker is named `po-<installation-id>`.

```sh
export CLOUDFLARE_ACCOUNT_ID='<account-id>'
export PO_CF_INSTALL_ID="$(openssl rand -hex 16)"
export PO_CF_ACTION=create
export PO_CF_MODEL='<openrouter-vendor/model>'
npm run plan
```

For OpenAI instead of OpenRouter, set `PO_CF_PROVIDER=openai` and `PO_CF_MODEL` to a model such as `gpt-4.1-mini`. Use a key for whichever provider you select.
For apply, configure `workers.dev` and set `CLOUDFLARE_API_TOKEN` through your secrets manager using an account-scoped Workers Scripts Edit token. Check quotas and billing. The endpoint is publicly reachable over HTTPS but gated by Po's owner token, not a multi-user boundary. Set `PO_CF_SECRETS_FILE` to the absolute path of a JSON file outside the starter, owned by you and mode `0600`, with only these keys:

```json
{
  "PO_ATTACH_TOKEN": "<at least 32 random characters>",
  "PO_PROVIDER_API_KEY": "<key for the selected provider>",
  "PO_ORG_KEY_WRAP": "<at least 32 random characters, distinct from PO_ATTACH_TOKEN>"
}
```

Generate the owner token and wrapping key separately, for example with `openssl rand -hex 32` for each. Keep the wrapping key in your secrets manager: changing it makes stored provider credentials unreadable. Never place secrets in the stack, a command line, or Git. Alchemy does not persist the token or secrets path; Wrangler supplies the file's secrets on creation. Do not run concurrent deployments or modify the secrets file while a deployment is running.

```sh
npm run deploy
```

Open the HTTPS URL printed by Wrangler and sign in with the owner token. Follow the [target validation checklist](../../docs/self-hosting.md#target-validation-status).

## Updates and retained data

- For updates, keep the same account, installation ID, and Alchemy stage. Set `PO_CF_ACTION=update`, unset `PO_CF_SECRETS_FILE`, then plan and deploy. The pinned Wrangler preserves existing secret bindings on update. Manage the stored model provider key in Po's **Settings > Providers** after initial import. This starter does not automate owner token rotation or wrapping-key replacement.
- After a failed create, retry only if you confirm the Worker is absent and fix the cause. If the Worker exists or you cannot verify ownership, stop. Create mode refuses an existing Worker. Update mode checks its ownership marker and refuses to recreate a missing Worker. The check is not an atomic lock against someone deploying independently. Use one writer and never run Wrangler directly against this Worker.
- Before upgrading package pins, verify the new release's migration order and rehearse recovery. Roll back code only if the old build can read the current storage schema; it will not reverse Durable Object migrations. Do not change class names or delete namespaces to recover an install.
- `alchemy destroy` forgets the command from Alchemy state. It does not uninstall the Worker, turn off ingress, or delete its data. For retained-data shutdown, disable ingress and retain the Worker and namespaces. This starter does not automate removal, backup, or restore.

Browser rendering, voice, and session containers stay off. This is the public package's bearer mode, not the signed-in Po Cloud service. The operator controls provider credentials and stored data.
