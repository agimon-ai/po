# ECS assessment: storage and access design required

Assessment only. No stack, task, IAM role, load balancer or provider API call was created. The existing Po Node host cannot be counted as an accepted ECS service merely because a container starts.

- [ECS task-managed EBS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ebs-volumes.html) is not a retained service database. EBS volumes attached to service-managed tasks are deleted when those tasks terminate. Standalone-task retention options do not establish the service-task contract.
- Ephemeral task storage is not a substitute. An EFS/NFS mount is not automatically suitable for Po's WAL SQLite store; demonstrate supported filesystem locking and durability before choosing any shared storage design.
- `desiredCount: 1` alone does not prohibit deployment overlap or supply cross-task writer fencing. Require explicit stop-before-handoff, one authoritative disk/store and recovery after forced termination. Do not silently clone snapshots into a new authoritative writer.
- ECS Exec is an administrative execution channel, not proof of an authenticated browser and WebSocket path to private Po listeners. Do not add a public load balancer as a shortcut. Define the private operator ingress, identity and revocation contract first.

Status: **blocked on retained single-writer storage and private browser access**, not tested on ECS. Clean install, model turn, same transcript after restart/upgrade, forced replacement, recovery and retained-data teardown remain open. A materially different persistence architecture requires explicit review before shipping a template.
