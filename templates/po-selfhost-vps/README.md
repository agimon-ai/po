# Po on an existing Linux VPS

Install a fresh Po host with Alchemy and OpenSSH. This starter is under local validation. A successful plan does not establish service readiness, and this starter has not passed the live release gates.

## Before you start

- On your machine for this deploy path: Node.js 24.11.1 or newer, npm, and OpenSSH. Run the commands below from this directory.
- On the VPS: Linux with systemd, system-wide Node.js 24.11.1 or newer and npm, and outbound access to the npm registry. Install `ss` (usually `iproute2`) to verify listeners, and `lsof` for Po's host scan. Node and npm must be accessible to the dedicated service user, not under an administrator's home directory.
- Use a dedicated host for one Po installation. The SSH account must be root or have passwordless sudo. Verify the host's SSH key fingerprint with your provider before trusting it. The starter uses strict host-key checking, no interactive prompts, and no agent forwarding.

## Plan and deploy

**Stop before apply without a vetted exact Po and Po Web pair.** The default public pins predate immutable installs, but the starter accepts and installs them in a root-owned release. Set both `PO_VPS_PO_VERSION` and `PO_VPS_PO_WEB_VERSION` to the vetted pins before applying. The starter sets `PO_IMMUTABLE_INSTALL=1` in the systemd unit; there is no extra CLI flag.

```sh
npm ci
export PO_VPS_SSH_TARGET=admin@your-vps.example
npm run plan
```

The plan is local after `npm ci`, which may need registry access. With a vetted pair, replan with those pins, run `npm run check-host`, then `npm run deploy` only after reviewing the plan and host check. It previews the SSH convergence step, not changes inside the VPS. `check-host` connects over SSH to check prerequisites and ownership without writing to the VPS. The first check or deployment creates `.po-selfhost/install-id` locally. Keep that file with the deployment configuration; from another checkout, set `PO_VPS_INSTALL_ID` to the `id=` value in `/var/lib/po-selfhost/installation`. Never edit the remote marker to take over an existing installation. Keep one checkout and Alchemy stage per VPS, and serialize deployment, uninstall, and recovery operations.

| Setting                                       | Default                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `PO_VPS_SSH_TARGET`                           | Required. A host, SSH alias, or `user@host`.                                       |
| `PO_VPS_SSH_PORT` / `PO_VPS_SSH_CONFIG`       | OpenSSH defaults. Use a trusted `ssh_config` file for custom keys or host aliases. |
| `PO_VPS_PO_VERSION` / `PO_VPS_PO_WEB_VERSION` | `0.0.0-alpha.170` / `0.0.0-alpha.169`. Use exact versions.                         |
| `PO_VPS_SERVICE_USER`                         | `po-agent`. Keep it fixed for the lifetime of the installation.                    |
| `PO_VPS_WEB_PORT` / `PO_VPS_HEADLESS_PORT`    | `7533` / `7534`. Use distinct, unused ports.                                       |

## Connect privately

Copy the generated SSH command from the successful install output. It includes `StrictHostKeyChecking=yes`, any configured SSH port and config file, and the configured Po web port on both sides. Open `http://127.0.0.1:<web-port>` with that same port. If it is already in use locally, set `PO_VPS_WEB_PORT` to a port free on both machines before deploying. Po Web rejects host-management requests when the browser port differs from its listen port.

The SSH account grants access to the console. Do not expose either Po port or treat this console as a multi-user boundary. Other processes with loopback access can reach the corresponding listener. Configure a provider in Po and follow the [target validation checklist](../../docs/self-hosting.md#target-validation-status).

### Optional: private HTTPS with Tailscale Serve

This option requires Po and Po Web builds that include Tailscale Serve support. The starter's current published pins do not include it. SSH remains the default and is still needed for initial host setup and pairing approval.

1. Enroll the VPS and browser device in your tailnet. Enable MagicDNS and HTTPS certificates. Restrict tailnet policy so only the intended owner can reach this device on TCP 443. Issuing a certificate makes the DNS name public in certificate transparency logs, not the service. Use a non-sensitive hostname.
2. Reserve TCP port `7543` on the VPS. Run `sudo systemctl edit po-selfhost.service` and add the following drop-in, replacing the example with the VPS's exact Tailscale DNS name:

   ```ini
   [Service]
   Environment=PO_TAILSCALE_SERVE_HOSTNAME=po-host.example-tailnet.ts.net
   ```

   Run `sudo systemctl restart po-selfhost.service`. Do not enable this option alongside Po's private LAN listener or environment-configured private relay. It uses the existing paired remote gateway instead of launching `cloudflared`. Choosing Tailscale on the tunnel card in Remote access settings does the same without the drop-in; the environment variable wins when both are set.

3. On the VPS, run `sudo tailscale serve --bg --https=443 http://127.0.0.1:7543`. Use **Serve**, not Funnel. Never proxy the raw Po Web or headless port. Do not add public inbound web rules to the VPS. Then open Po locally through the SSH tunnel, select the tunnel path in Remote access and turn it on. Po binds `127.0.0.1:7543` and checks through the HTTPS name that the pairing page answers and `/api/health` refuses; if either check fails, the connection stays off and the notice shows the command to run.
4. Open the pairing link shown in Po on an authorized tailnet device and approve that device from local Po Home. After pairing, use the HTTPS URL for day-to-day access without SSH. Verify that an unpaired browser is refused on protected routes and that a paired browser can reconnect to a session. `On` in local Po Home means that check passed when the connection started; Po does not watch Serve afterwards.

Use a dedicated VPS whose local users and processes are trusted. Before taking Po offline or uninstalling, remove the Serve route on that node with `sudo tailscale serve --https=443 off` and turn off the remote connection in Po. After a restart, Po does not restore the `PO_TAILSCALE_SERVE_HOSTNAME` override connection automatically. A saved Tailscale setting can restore if the enabled tunnel intent is still valid. Check the connection after restarting and re-enable it locally if needed. Tailscale Serve is configured separately from Alchemy, so uninstall and Alchemy destroy do not remove that route or the VPS from the tailnet.

## Operations and recovery

Run these read-only checks on the VPS as an administrator. Set `PO_VPS_WEB_PORT` in your shell to the deployed web port if it differs from the default:

```sh
sudo systemctl status po-selfhost.service
sudo journalctl -u po-selfhost.service -n 80 --no-pager
sudo ss -ltn
curl --fail "http://127.0.0.1:${PO_VPS_WEB_PORT:-7533}/api/health"
```

Check that Po's listeners are loopback only. Health does not verify browser access, WebSocket reconnect, a model turn, or transcript recovery.

- **Back up before upgrading.** Stop `po-selfhost.service`, then take a private, consistent backup of `/var/lib/po-selfhost`, including `home`, `workspace`, and the installation marker. Preserve file ownership and permissions. Also retain the deployment settings and version pins. Restart after backing up if you are not applying an update immediately. The backup may contain credentials; protect it accordingly.
- **Upgrade or recover.** Set both version pins, then plan and deploy again. If readiness fails, the fallback to the previous release is best effort. Before relying on it, inspect the active symlink (`readlink /opt/po-selfhost/current`), systemd unit, listeners, and health. That does not reverse data or configuration changes. For recovery, stop the service and restore the matching cold backup and ownership before redeploying the previous pins. Never restore over a live service or run a second instance against the same state.
- **Uninstall with data retained.** `npm run uninstall` removes the service and application files but keeps the state and the service account. Confirm the target and retain the installation ID for a reinstall. `alchemy destroy` forgets the SSH command resource; it does not uninstall the service.

There is a separate irreversible purge, `npm run uninstall -- --purge-data --confirm <install-id>`. Only use it after confirming the VPS and installation ID and verifying a backup. It deletes the Po home, workspace, and service account.

## Local verification

Run `npm ci` and `npm test`. The suite exercises configuration, ownership checks, and an Alchemy plan without opening an SSH connection. Passing these tests does not verify live reboot, upgrade, or restore.
