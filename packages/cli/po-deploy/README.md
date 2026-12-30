# Po Deploy

`@agimon-ai/po-deploy` includes Alchemy and the deployment stacks. This deploy path requires Node.js 24.11.1 or newer, npm, and Linux or macOS. No checkout, starter copy, or separate Alchemy install is needed.

## Deploy

Use a dedicated directory per installation. Keep its private `.po-deploy/` directory, which contains per-target state, and serialize changes. Start with `--plan`. It does not contact a deployment provider, but `npx` may need the npm registry on first run. To apply after reviewing the plan, remove `--plan`; Alchemy asks for confirmation. Use `--yes` only for an already reviewed apply.

### VPS prerequisites

Use local OpenSSH and verify the VPS host key through a trusted channel before adding it to `known_hosts`. Use a dedicated Linux VPS with systemd, root or non-interactive sudo access, system-wide Node.js 24.11.1 or newer and npm, `ss`, `lsof`, and outbound registry access. Node and npm must be accessible to the service user.

**Do not apply with the default public pins.** They predate immutable installs, but the starter still installs them in a root-owned release. Set both `PO_VPS_PO_VERSION` and `PO_VPS_PO_WEB_VERSION` to a vetted exact pair. If you have none, stop at the plan:

```sh
npx @agimon-ai/po-deploy vps admin@your-vps.example --plan
```

The tunnel command prints only after a successful install. Keep Po's listeners private. [Private HTTPS with Tailscale Serve](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve) is an opt-in for supporting Po builds, not enabled by this CLI or supported by the default pins.

### Cloudflare prerequisites

Before planning, set `CLOUDFLARE_ACCOUNT_ID` and `PO_CF_INSTALL_ID` (both 32 lowercase hex characters), `PO_CF_ACTION` (`create` for a fresh Worker, `update` for the same installation), and `PO_CF_MODEL`. Generate `PO_CF_INSTALL_ID` once with `openssl rand -hex 16`, then save and reuse it. The Worker is named `po-<id>`. `PO_CF_PROVIDER` defaults to `openrouter` with a `vendor/model` ID; for `openai`, use an OpenAI model ID such as `gpt-4.1-mini`.

```sh
npx @agimon-ai/po-deploy cloudflare --plan
```

Only apply needs the account's `workers.dev` subdomain configured and `CLOUDFLARE_API_TOKEN` with account-scoped Workers Scripts Edit. For creation, set `PO_CF_SECRETS_FILE` to an absolute path to a private JSON file you own (mode `0600`), containing only `PO_ATTACH_TOKEN`, `PO_PROVIDER_API_KEY`, and `PO_ORG_KEY_WRAP`. Generate the attach token and wrapping key separately with `openssl rand -hex 32`. Retain the wrapping key to preserve access to stored credentials. Keep secrets out of Git and unset the secrets file for updates. Sign in at the HTTPS URL Wrangler prints with the attach token. Do not adopt an existing Worker or switch deployers. Optional browsing and containers stay off.

See [self-hosting](https://github.com/agimon-ai/po/blob/main/docs/self-hosting.md) for deployment checklists. VPS and Cloudflare are supported CLI targets; EC2 and Hetzner are separate infrastructure references, not CLI commands.

`po-deploy` has no rollback or uninstall command. Use the [VPS recovery and uninstall procedure](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-vps/README.md#operations-and-recovery) with the same SSH settings and installation ID from `.po-deploy/vps/.po-selfhost/install-id` (set `PO_VPS_INSTALL_ID`; verify against the host marker). For Cloudflare, use the [Worker recovery and retained-data guidance](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-cloudflare/README.md#updates-and-retained-data) with the original account and `PO_CF_INSTALL_ID`, which must match the Worker's ownership marker. Keep the CLI state and its fixed `po` stage; do not apply from a fresh starter state as a recovery shortcut.
