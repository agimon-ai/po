---
name: cloudflare
description: Build, verify, and deploy a standalone self-hosted Po Worker to Cloudflare Workers and Durable Objects using @agimon-ai/po-cloudflare. Not for native releases or local-only development.
---

# Deploy Standalone Po to Cloudflare

Build and dry-run first. Publishing, setting secrets, changing routes, and enabling paid capabilities need the person's explicit approval in this conversation. A request to add or edit this skill is not permission to deploy.

## 1. Choose the deployment

Ask which Cloudflare account, environment, Worker name, and public origin to use. Confirm whether this is a first deployment or an update. Never infer the target from a saved login.

Source of truth: `packages/cli/po-cloudflare/README.md` and `packages/cli/po-cloudflare/wrangler.jsonc` (owner attach token by default, or `PO_CLOUD_MODE=signed-in` when configured).

Read those files before running commands. Paths below are relative to the repository root unless a `cd` says otherwise. Use installed Wrangler, not an unpinned download. Node 24 or newer and the Workers Paid plan are required by the standalone package's current documentation. Check the dry-run bundle size against the selected account's limits.

## 2. Preflight

```sh
git status --short
git rev-parse HEAD
```

Identify exactly which revision and local changes would ship. Do not reset or stash the person's work. Resolve unrelated dirty files with the person before release. Confirm credentials with `pnpm exec wrangler whoami` in `packages/cli/po-cloudflare`. If authentication is missing, let the person sign in or provide an account-scoped API token through their secret mechanism, never chat, committed config, or logged command arguments.

Keep every existing Durable Object binding, class export, name, and migration tag. Never renumber or delete migrations, rename an existing Worker to fix a deploy, or delete objects to recover. Migration changes require a separately reviewed data plan. Preserve `run_worker_first` and the authentication layer.

For source changes, run the affected Nx lint, typecheck, build, and test targets, plus the repository's packed-install system tests before release (`pnpm nx run @agimon-ai/po-cli:test-system`). A dry-run is packaging evidence, not a substitute for tests.

## 3. Standalone self-hosted Worker

For a workspace source deployment, run from the repository root:

```sh
pnpm nx run-many -t lint typecheck test -p @agimon-ai/po-cloudflare
pnpm nx run @agimon-ai/po-cloudflare:build
```

Use a person-approved deployment config copied from `packages/cli/po-cloudflare/wrangler.jsonc`. Keep the tracked shared config unchanged. Set its Worker name and account explicitly; point `main` and `assets.directory` at the built `dist/worker.js` and `dist/assets` using paths relative to the copied config, or absolute paths. Keep all bindings, compatibility flags, and migration history intact. For a published-package deployment instead, follow the package README's install recipe with an explicitly selected version; do not silently substitute npm output for the requested workspace revision.

Set non-secret vars in that deployment config: `PO_DEFAULT_PROVIDER`, `PO_DEFAULT_MODEL`, and `PO_PROVIDER_BASE_URL` from the person's provider choice. For a custom domain, configure the approved route and `PO_SELF_HOST_ORIGIN` to the exact HTTPS origin. Keep `PO_CLOUD_MODE` unset for attach-token self-hosting. If stock signed-in mode is requested, stop and confirm its identity and encryption configuration from the package README before proceeding.

In the commands below, `DEPLOY_CONFIG` is the absolute path to that reviewed config, not a literal placeholder. Run from `packages/cli/po-cloudflare`:

```sh
pnpm exec wrangler deploy --config "$DEPLOY_CONFIG" --dry-run
pnpm exec wrangler secret list --config "$DEPLOY_CONFIG"
pnpm exec wrangler deployments list --config "$DEPLOY_CONFIG"
```

A first deployment may not yet have a Worker for the listing commands. Confirm that this is expected, not a wrong account or Worker name. With separate approval, provision missing secrets interactively:

```sh
pnpm exec wrangler secret put PO_ATTACH_TOKEN --config "$DEPLOY_CONFIG"
pnpm exec wrangler secret put PO_PROVIDER_API_KEY --config "$DEPLOY_CONFIG"
```

The attach token must be at least 32 random characters. Never print it or the provider key, put them in vars, or regenerate an existing token during an update. Secret writes are remote mutations and can create or update the Worker before the main deploy, so they require approval too.

Keep browser, remote MCP, speech, and containers off unless explicitly requested. `PO_CLOUD_WEB=on` requires the Browser Rendering binding and incurs usage. `PO_CLOUD_COMPUTER=on` also needs the container block, Docker, and account support for Containers to provide a shell; it can move session files even without a working container. Confirm cost and storage consequences before enabling it. Use the package README for capability limits and setup, not guessed bindings.

For signed offline web bundles, preserve the existing signing key and use a higher `PO_BUNDLE_REVISION`. Do not deploy an unsigned build over a paired signed build. Keep signing keys outside git and logs. Record `shasum -a 256 dist/worker.js` from this package directory.

After the approval in step 4, publish from this package directory:

```sh
pnpm exec wrangler deploy --config "$DEPLOY_CONFIG" --keep-vars
```

## 4. Approval gate

Before any remote mutation, state the target account, environment, Worker, public URL, source revision or package version, Worker checksum, dry-run and test results, route/var/secret changes (names only), migration impact, and any newly billed capability. Ask for explicit approval of those exact changes. If the inputs change, repeat preflight and approval. Never combine the approval request and publishing in one unattended command.

## 5. Verify and report

After deployment, capture Wrangler's deployment/version ID and URL, then check the confirmed HTTPS origin:

```sh
curl -fsS "$PUBLIC_ORIGIN/healthz"
```

Expect `ok`. Also check the deployed sign-in boundary without credentials, then, with the person signing in, verify workspace listing, creating a disposable session, one model reply, and reconnecting to that session. Ask before sending a model request or making test data; delete only the disposable session you created. For attach-token self-hosting, sign in through `/api/owner/sign-in` without exposing the token. For stock signed-in mode (`PO_CLOUD_MODE=signed-in`), verify `/api/auth/device/code` -> `/api/auth/browser/device` -> `/api/auth/device/token`.

If deployment fails or a command is interrupted, inspect its status and current deployment before retrying. Do not treat a failed health check as permission to redeploy or change secrets. Record the prior deployment ID for recovery; rollback is a separate approved mutation, and code rollback does not undo Durable Object migrations, secret rotation, or data writes.

Report source checks, dry-run packaging, remote deployment acceptance, health/auth checks, and functional smoke results separately. Mark anything not run as unverified. A `200` health response alone does not prove sign-in, tenant isolation, or model execution works.
