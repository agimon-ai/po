# Cloud Run assessment: not an equivalent Node host

Assessment only. No Cloud Run service, IAM policy, DNS entry or cloud API call was created.

- [WebSockets](https://docs.cloud.google.com/run/docs/triggering/websockets) remain subject to the request timeout. Clients must reconnect; session affinity is best effort. A healthy revision and `max-instances=1` do not prove continuity, one writer through revision overlap, or transcript recovery.
- The writable container filesystem is not durable authoritative state. [Cloud Run NFS mounts](https://docs.cloud.google.com/run/docs/configuring/instances/nfs-volume-mounts) do not support file locking. Do not place Po's WAL SQLite database on that mount. Object storage mounts are not evidence of POSIX SQLite locking either.
- Private/authenticated ingress must support both browser HTTP and WebSocket upgrades and identity revocation. A Cloud Run URL alone does not establish Po's operator access boundary.

Status: **blocked for the unchanged long-lived Node host and WAL SQLite layout**. A different database/runtime composition, durable ownership model and reconnect protocol require explicit architecture design and tests. Retained-data uninstall must be separate from service teardown. None of install, model turn, restart/upgrade continuity, forced replacement, recovery or browser acceptance is established by this assessment.
