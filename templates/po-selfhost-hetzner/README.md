# Po on Hetzner: offline provisioning reference

This beta.87 reference declares a dedicated VM and an SSH-only firewall. It is not a deployed stack or a retained-storage/replacement acceptance pass. The existing [VPS bootstrap](../po-selfhost-vps/) remains a separate explicit step, with its release pins unchanged.

## Offline plan

Use Node.js 24.11.1 or newer. From this directory, run `npm ci` first (requires registry access or a populated npm cache). Only the checks after dependency installation are offline:

```sh
npm ci
export PO_HETZNER_SSH_CIDR=203.0.113.7/32
export PO_HETZNER_SERVER_TYPE=cx23
export PO_HETZNER_IMAGE=ubuntu-24.04
export PO_HETZNER_LOCATION=nbg1
export PO_HETZNER_SSH_KEY_ID=12345
npm run plan
npm run typecheck
npm test
```

These are fixture settings, not verified availability or deployable credentials. The SSH key must already exist in the intended Hetzner project. The only allowed inbound traffic is TCP 22 from one IPv4 /32. IPv6 is disabled. Egress remains available for package installation. There are no public Po ports, DNS resources or application processes in this declaration.

Expect `Plan: 2 to create`, with `[PoHost] create` and `[PoSsh] create`. Ingress is TCP 22 only, with `enableIpv6: false`.

`npm run plan` runs the full native Alchemy planner without exclusions in temporary empty local state. `scripts/offline.cjs` simulates empty server/firewall discovery and the CLI version lookup. Telemetry is disabled, credentials are fake, and no existing credentials, dotenv files, profiles or deployment state are inherited. All other requests, sockets and SSH are denied. Fixture files are removed afterward. This is fresh-declaration evidence, not cloud drift, pricing, capacity, permissions or readiness validation. Native `alchemy plan` performs provider API discovery in beta.87 and must not replace this command under offline-only authorization.

## Intended operator handoff, not executed

No deployment command is supplied here. A future approved deployment needs real provider configuration and persistent local Alchemy state, not the temporary fixture. Keep one checkout/stage and serialize operations. Both resources use `RemovalPolicy.protect()`. After the policy is stored, Alchemy rejects their replacement and deletion. Do not remove protection, rename the stack/stage, use `--adopt`, or switch state directories to bypass that refusal.

`deleteProtection: true` also requests Hetzner delete/rebuild protection. It is not sufficient alone: beta.87's provider clears that protection before its own delete operation. The Alchemy protection decoration is therefore essential. Neither mechanism prevents a different authorized operator from deleting data.

The provider normally adds a NodeSource Node 26 root bootstrap even when no `userData` is supplied. This reference supplies a no-op raw MIME cloud-config to bypass that behavior, as supported by beta.87 `composeUserData`. It does not install Po, change Node/Po pins or download a root installer. Actual cloud-init behavior remains unverified.

After an independently approved provision:

1. Record the server ID, location and SSH address. Verify the SSH host key fingerprint through a trusted Hetzner console channel before adding it to `known_hosts`. Never disable strict host-key checking or trust unauthenticated `ssh-keyscan` alone.
2. Install and verify the [VPS prerequisites](../po-selfhost-vps/README.md#before-you-start) using a reviewed procedure. In that existing template, set `PO_VPS_SSH_TARGET=root@<verified-address>` (or a verified passwordless-sudo account). Keep its installation ID and use its plan, check-host and install instructions.
3. The VPS bootstrap provides the non-root immutable systemd service, private Po listeners and strict SSH. The public pins still predate the immutable-install correction; this reference does not remove that release gate. Use only the guide's strict loopback tunnel, with matching browser/listener ports. Do not expose Po or treat it as a public multi-user boundary.

## State and teardown limitations

Fresh state is on the server root disk at `/var/lib/po-selfhost`. Root state is not independent of the VM. VM deletion, rebuild, a new checkout/stage or provider recreation after external deletion must not be treated as recovery. Protection does not supply backups or continuous ownership checks.

Stop Po and take a private consistent backup of the complete state, installation marker and ownership before upgrades or any deliberate replacement. A separately retained Hetzner Volume and verified provider-ID/UUID mount guard, continuous mount loss and ordered cross-VM handoff are optional recovery work, not prerequisites silently added to fresh install. This reference never formats or auto-attaches a disk. Do not restore over a live writer.

`alchemy destroy` is intentionally refused. VPS uninstall retains application state but does not delete the cloud VM. Removing protection or deleting/rebuilding through the provider is a separate destructive operator decision after backup verification. Retained external disks and backups, if later added, require their own explicit cleanup decision.

Local tests check TypeScript types, fixture-backed native plans, invalid CIDR and missing-setting rejection, and source protection assertions. Validate provider provisioning, cloud-init, host-key verification, bootstrap, authenticated browser/model access, upgrades, recovery, and teardown in your target Hetzner project before production use.

Source contracts: `@alchemy.run/hetzner@2.0.0-beta.87`, `src/Server.ts` (`composeUserData`, `ServerProps`, provider delete), `src/Firewall.ts`; `alchemy@2.0.0-beta.87`, `src/RemovalPolicy.ts`. [Hetzner volumes](https://docs.hetzner.com/cloud/volumes/overview/).
