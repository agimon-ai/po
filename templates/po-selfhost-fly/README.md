# Fly Machines assessment: reference stack blocked

No executable stack is supplied. This is a point-in-time offline `@alchemy.run/fly@2.0.0-beta.87` source assessment, not a Fly deployment result or a silent release exclusion. For an implementation with local validation, see the [Linux VPS target](../po-selfhost-vps/) and its release-pin requirement.

## Storage blocker

`src/MountVolume.ts` defines `DiskSpec`, a per-replica managed disk specification. It accepts size, path, name, snapshot/fork settings and encryption. It does not accept an independently retained existing volume ID for attachment. `sourceVolumeId` forks storage, it is not reattachment of the authoritative disk.

`src/Volume.ts` is a set of lifecycle helpers, not a separately exported `Fly.Volume` Alchemy resource. `src/index.ts` exports MountVolume and VolumeSnapshot, not a retained Volume resource. Machine-managed disks therefore cannot independently receive `RemovalPolicy.retain()`.

`src/replicas.ts` calls `deleteVolume` for unused extra disks during reconciliation and for recorded volume IDs during replica-set deletion. Protecting or retaining a Machine can prevent its deletion path, but cannot prevent those disk deletions inside an ordinary reconciliation. Protecting the parent App does not change that behavior. Disabling Machine auto-destroy alone is insufficient.

A safe reference needs an independent retained volume resource, no-delete reconciliation, and explicit one-writer reattachment. Snapshot restore or `sourceVolumeId` cloning must not silently replace an original transcript store. Snapshots need a consistent cold-backup procedure and do not establish live durability or a no-replay restore.

## Access and lifecycle gates

Do not add public services/IP assignments merely to make health reachable. [Fly SSH](https://fly.io/docs/flyctl/ssh-console/) and [proxy access](https://fly.io/docs/flyctl/proxy/) are candidates, not verified Po authenticated browser boundaries. Prove private access to the actual loopback listener, matching browser/listener ports, WebSocket reconnect and revocation. Managed volume ownership/initialization for UID 1000, shutdown-before-detach, replacement, exclusive writer fencing and original transcript recovery remain open.

A volume is tied to placement and is not automatically a replicated database. Review [Fly volume limitations](https://fly.io/docs/volumes/overview/) before defining recovery. Do not generate an apparently safe stack using disposable Machine-managed disks, a hidden manual disk, an ephemeral fallback, or an assumption that retain on the Machine covers reconciliation. Implement a native reference only after retention and access contracts can be enforced. No provider APIs, Docker engines or Machines were contacted here.
