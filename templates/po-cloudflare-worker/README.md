# Po on Cloudflare Workers

Use GitHub and one Cloudflare account for all four deployments. [Cloudflare creates one project per button](https://developers.cloudflare.com/workers/platform/deploy-buttons/#limitations). Each button creates a separate repository. Keep the suggested Worker names and the default build and deploy commands. If any of these names already exists, stop. Do not connect a new host to existing services: they handle private data, including model requests and credentials.

Deploy the first three Workers, then wait for all three builds to succeed before deploying the host. Keep workers.dev and preview URLs off for the private Workers. Only the host needs secrets.

| Step | Worker name               | Purpose         | Deploy                                                                                                                                                                                                                 |
| ---- | ------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `po-cloudflare-images`    | Images          | [![Deploy Images to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/images)             |
| 2    | `po-cloudflare-providers` | Model providers | [![Deploy Model providers to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/providers) |
| 3    | `po-cloudflare-codemode`  | Code Mode       | [![Deploy Code Mode to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/codemode)        |
| 4    | `po-cloudflare-worker`    | Po host         | [![Deploy Po host to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/main)              |

Before step 4, save three different random 64-character alphanumeric passwords in your password manager. Enter them as **Worker secrets** in Cloudflare, never in a URL, repository or build variable:

- `PO_ATTACH_TOKEN`: owner sign-in token. Anyone with it can access your host.
- `PO_ORG_KEY_WRAP`: protects stored provider credentials.
- `PO_VAULT_KEY`: protects vault data.

Open the HTTPS URL for `po-cloudflare-worker` and sign in with `PO_ATTACH_TOKEN`. Add a model provider in AI settings. This creates a new host without copying your local data. The URL is public, but Po checks owner access before serving the app.

## Builds and updates

Each project builds the same pinned Po commit from GitHub with the personal profile and all three splits. The main Worker binds to Images and Providers over private RPC and to the Code Mode Worker’s SQLite Durable Object. Keep all four revisions aligned, deploy the host last, and preserve secrets, names and migration history. Keep the source commit available when merging or updating the pin.

Each Worker targets the [Workers Free upload limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size). CPU, storage, build and request quotas apply separately. Model providers may charge for usage. This profile omits enterprise SSO, browser automation, containers, Voice, Style System, Workflow and Log plugins. The unsigned shell does not support offline pairing.

To check a template locally, copy its directory outside the workspace. With Git, Node.js 24 and npm, run `npm ci`, `npm run build`, then `npm run dry-run`. No Cloudflare credentials are needed.
