# Railway assessment: reference stack blocked

No executable stack is supplied. This is a point-in-time offline beta.87 source assessment, not an exclusion from the release matrix or a Railway deployment result. For an implementation with local validation, see the [Linux VPS target](../po-selfhost-vps/) and its release-pin requirement.

## What is established

- `@alchemy.run/railway@2.0.0-beta.87`, `src/MountVolume.ts` enforces one volume per service. `src/Volume.ts` supplies a distinct `Railway.Volume` resource, so an Alchemy retention/protection policy can decorate the disk. The parent project must also be protected against deletion; retaining a child alone is not a parent-deletion contract.
- The one-disk layout is no longer blocked merely by the image's two default paths. A local Debian Lima ext4 fixture showed that narrow initialization of `home` and `workspace` on one disk lets the unchanged entrypoint run as 1000:1000, rejects a second writer with exit 73, and preserves both markers across remount/restart. That is local fixture behavior, not evidence of Railway mount behavior.
- `ServiceProps` has no replica-count setter. `Service.replicas` is observed only. `src/Service.ts` explicitly says Alchemy does not pin a count. Selecting a region does not enforce one replica.

## Contracts still missing

1. **Single writer and handoff:** native beta.87 service resources cannot declaratively pin one replica. Prove Railway's volume attachment/deploy ordering and writer fencing without relying on a default replica count or an assumed cross-host filesystem lock. A local exit-73 fixture is not provider-side fencing.
2. **Mount ownership:** actual Railway root-owned mount initialization must make only the two state subdirectories writable by UID/GID 1000. Do not run Po as root, recursively chown the release, use chmod 777, or silently start on an unmounted path. No native initializer contract has been established here.
3. **Private access:** no ServiceDomain or TcpProxy should expose Po publicly. [Railway SSH](https://docs.railway.com/cli/ssh) documents loopback forwarding, but authenticated browser access, matching browser/listener ports, WebSocket reconnect and access revocation remain unverified for Po. A public service URL is not an equivalent boundary.
4. **Retention:** prove service replacement/uninstall and project cleanup leave the original disk recoverable, with an explicit separate purge. Volume policy alone does not prove provider reattachment, project survival or consistent backup/restore.

Do not work around these gaps using a shell provisioning resource, silent dashboard assumptions, a second unretained volume, or an empty ephemeral state path. Reconsider a native reference when the replica/attachment and initializer contracts can be enforced and privately accessed, then verify model turns, transcript survival across upgrades, writer fencing, recovery, and retained-data teardown.

References: [Alchemy Railway volumes](https://alchemy.run/railway/data/volumes/), [Railway volumes](https://docs.railway.com/reference/volumes), exact beta.87 source files `src/Service.ts`, `src/Volume.ts`, `src/MountVolume.ts`. Provider APIs were not contacted in this assessment.
