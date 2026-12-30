# Po self-hosting

[Back to Po](../README.md)

You can run Po on your own infrastructure as a Node.js host (Linux VPS, Docker, or Kubernetes) or on Cloudflare Workers and Durable Objects. Node hosts support both **SQLite** (zero-config default) and **PostgreSQL** for persistent host and session storage.

## Deployment options

- **Node.js host (VPS, Docker, or Kubernetes):** Runs the full Po runtime on Linux or macOS with Node.js 24+, SQLite or PostgreSQL storage, and access to local machine tools, sandboxes, and stdio MCP servers.
- **Cloudflare Workers and Durable Objects:** Runs Po's core server runtime on Cloudflare infrastructure. Capabilities that require a local machine (local stdio MCP servers, local lint, local OS sandboxes, computer use, and host-owned auth) are excluded cleanly by policy. See the [Platform Matrix](platforms.md) for the full comparison.

## Quickstart with `po-deploy`

Use [`@agimon-ai/po-deploy`](../packages/cli/po-deploy/README.md) from a dedicated directory for each installation (requires Node.js 24.11.1+ on Linux or macOS). It bundles Alchemy and stores deployment state in `.po-deploy/`.

Preview a VPS deployment plan without connecting to your server:

```sh
npx @agimon-ai/po-deploy vps admin@your-vps.example --plan
```

Before applying a VPS plan, set `PO_VPS_PO_VERSION` and `PO_VPS_PO_WEB_VERSION` to a vetted release pair. See [Po Deploy](../packages/cli/po-deploy/README.md) for VPS and Cloudflare prerequisites.

## Database: SQLite and PostgreSQL

Po's database layer (`@agimon-ai/po-db`) works with both SQLite and PostgreSQL on Node hosts.

### SQLite (default)

By default, a Node host stores host and session data in `<po home>/db/po.sqlite`. Keep this file on a single-writer local disk with working POSIX file locks (not NFS).

### PostgreSQL

For managed databases, container deployments, or multi-host setups, install the optional [`@agimon-ai/po-db-postgres`](../packages/hosts/po-db-postgres/README.md) host adapter and select it in `~/.po/config.yaml`:

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
```

Pass the connection string via the `PO_DATABASE_URL` environment variable, or replace `urlEnv` with `secretFile` pointing to an owner-only file (`0600`) outside `<po home>/db`. The host shares one connection pool for both host data and session storage, and fails explicitly rather than falling back to SQLite if the adapter or secret is missing. Switching adapters does not automatically migrate existing SQLite data.

Every active store needs PostgreSQL models and migrations. Switching adapters does not copy SQLite data. Edge hosts support SQLite only.

### Trusted host overrides

A plugin that ships only SQLite models stops on PostgreSQL with a message that names it. You can supply the missing models yourself in the host `config.yaml`, by package, model name and dialect:

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
  models:
    '@example/po-notes':
      notes:
        postgres:
          entry: ./database-models/notes.postgres.server.ts
```

The path is relative to the folder `config.yaml` is in, and the file must really be inside it. Its default export is a `definePostgresModel` whose tables match the plugin's SQLite tables. Install `@agimon-ai/po-build`, `@agimon-ai/po-db-postgres` and `drizzle-orm` in that folder, then:

```sh
po db prepare @example/po-notes
po db approve @example/po-notes <digest>
po db migrate --dry-run
po db migrate --apply
```

`prepare` compiles the file and prints its SQL and a digest. Nothing is used until you approve that digest. The server never compiles these files: at startup it checks the approved copies in `<po home>/db-models` and stops the plugin if anything changed.

- Only the host `config.yaml` may set this. Workspace, repository, session and plugin configuration is refused.
- It fills gaps only. Po packages and dialects a plugin already ships cannot be replaced.
- After a plugin update that changes its tables, update your file, then prepare and approve it again. Applied revisions are never rewritten.
- If a later plugin version ships PostgreSQL itself, the plugin stops until you compare its first migration with your tables and remove the entry.

### Upgrades and migrations

Before upgrading Po or adding plugins that own database tables:

1. Take a restorable backup of your SQLite file or PostgreSQL database.
2. Inspect pending changes with `po db status` and `po db migrate --dry-run`.
3. Apply the reviewed migration plan with `po db migrate --apply`, then re-check `po db status`.

## Private browser access

Self-hosted Node deployments do not expose Po's local ports to the public internet by default:

- **SSH tunnel (default on VPS):** Forward the loopback port over SSH when you need Po Home.
- **Private HTTPS with Tailscale Serve (optional):** Follow the [Tailscale Serve setup](../templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve) to terminate TLS on your tailnet and route to Po's origin-pinned gateway. Do not enable Tailscale Funnel or expose the local Po Home listener directly.

## Target validation status

The deployment starters create fresh Po hosts and do not migrate existing workspaces, sessions, or credentials. Many targets below have local fixture coverage rather than full hosted end-to-end validation; run the verification checklist below on your deployment before relying on it.

| Target                                                                                                                                                                                  | Access model                               | Current status                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Linux VPS](../templates/po-selfhost-vps/)                                                                                                                                              | SSH tunnel (default) or Tailscale Serve    | Fixture-tested for install, onboarding, reboot, upgrade with transcript recovery, rollback, and cold restore.                                                                            |
| [Cloudflare Workers](../templates/po-selfhost-cloudflare/)                                                                                                                              | HTTPS URL with owner-token sign-in         | Tested on a disposable Worker for sign-in, model turns, and transcript reopen; upgrade and restore tested locally on `workerd`.                                                          |
| [Docker](../templates/po-selfhost-docker/)                                                                                                                                              | No published ports (SSH / private network) | Tested on local arm64 and remote Docker over SSH for non-root startup, single-writer exclusion, and retained volumes.                                                                    |
| [Kubernetes](../templates/po-selfhost-kubernetes/)                                                                                                                                      | RBAC-limited `kubectl port-forward`        | Tested in local `kind` clusters for single-pod write exclusion, retained PVCs, and readiness; hosted cloud CSI validation is open.                                                       |
| [Hetzner](../templates/po-selfhost-hetzner/) & [AWS EC2](../templates/po-selfhost-ec2/)                                                                                                 | SSH-only VM provisioning + VPS starter     | Fixture-tested provisioning plans; live cloud end-to-end validation is open.                                                                                                             |
| [Railway](../templates/po-selfhost-railway/), [Fly Machines](../templates/po-selfhost-fly/), [AWS ECS](../templates/po-selfhost-ecs/), [Cloud Run](../templates/po-selfhost-cloud-run/) | Early platform assessments                 | Not ready as turnkey SQLite starters due to replica pinning, volume retention, or WebSocket/file-lock limits. Use PostgreSQL or a VM/container host with retained single-writer storage. |

### Operator verification checklist

Run these checks on any deployed target before trusting it with real work:

1. **Refuse unauthorized access:** Confirm requests outside your tunnel, port-forward, or authenticated session are rejected.
2. **Verify provider setup:** Sign in and confirm your model provider appears under **Settings > Providers**.
3. **Run a marker turn:** Send a real prompt with a unique marker string and confirm the model replies.
4. **Verify reconnect:** Disconnect and reconnect the browser, confirming it rejoins the same session.
5. **Verify persistence across restart or restore:** Restart, upgrade, or restore from backup and confirm the transcript still contains your marker turn.

## Custom Cloudflare Worker with private plugins

To bundle your own private Po extension into a Cloudflare Worker without modifying Po, see the [Cloudflare sample app](../tests/po-cloudflare-sample/). Build your extension first, pass its directory to `buildCloudflare` from `@agimon-ai/po-cloudflare-kit/build`, and replace `workspace:*` dependencies with matching published Po versions when building outside this repository.

## Release gate

Before shipping a self-hosting target or multi-host release, confirm release evidence on the target infrastructure (not just a dry-run plan or `/healthz` check):

- Clean install, authenticated browser access, WebSocket reconnect, and a real model turn.
- Same-transcript recovery after restart, upgrade, and backup restore without silent replay.
- Exclusive storage ownership (for SQLite) or verified PostgreSQL migrations, with uninstall retaining user data unless explicitly purged.
- For multi-host and remote-relay rollouts, verify that revoking access closes active streams immediately, dropped acknowledgments do not start duplicate sessions or workflows, and rolling back disables new remote connections cleanly.
- Follow the [Native Host API SemVer policy](architecture.md#native-host-api-semver-policy) when publishing host updates.
