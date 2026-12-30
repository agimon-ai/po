---
name: codemode-how-to-audit-trail
description: 'Check who last changed a file or Calendar event and who you can ask about it now through the read-only auditTrail namespace: history, latest editor, and live contact hints.'
---

# Use auditTrail from code mode

Use these tools on demand when you need attribution or coordination. Do not call them routinely after reading, editing or writing a file. Automatic notices use live presence and short-lived editor hints. A cache miss can load one recent page without following moves. No notice does not mean nobody edited a file.

File tracking covers workspace files, Spaces (including Personal), and session artifacts. Temporary files and unrelated paths are excluded. Calendar events have a separate resource type.

The `auditTrail` namespace is read-only. It shows compact references to **who successfully changed a resource** and **who you can ask about it right now**. It never exposes file contents, diffs, raw store access, global search, actor-wide history, or an `ask` wrapper.

Before your first call in an `exec`, you can check the current signature with `discover({ namespace: 'auditTrail' })`. Reading history never grants access to a resource, session, or communication channel. **A contact hint is advisory, not authorization**; every delivery still reauthorizes at send time.

## Query history and latest editor

- `auditTrail.history({ resource, limit?, cursor?, includeLineage?, includeContacts? })`: newest first, default `limit` 10, maximum 50. Authorized move lineage and live contact hints are included by default.
- `auditTrail.latest({ resource, excludeSelf? })`: newest qualifying edit, excluding the calling session by default.

Inaccessible and missing resources return indistinguishable empty results. If `degraded: true` is returned, audit coverage may be incomplete; do **not** treat empty history as proof nobody edited the resource.

## Examples

### File history

```ts
const page = await auditTrail.history({
  resource: { kind: 'file', path: '/workspace/docs/spec.md' },
  limit: 10,
});
return page;
```

### Latest editor excluding yourself

```ts
const { entry, degraded } = await auditTrail.latest({
  resource: { kind: 'file', path: '/workspace/docs/spec.md' },
});
return { entry, degraded };
```

### Calendar event

```ts
const page = await auditTrail.history({
  resource: { kind: 'calendar.event', id: 'evt_123' },
});
return page;
```

## Acting on contact hints

Each entry may include a live `contact` hint describing the current channel; never assume a past editor is still reachable:

- **Self (`channel: 'self'`)**: Consult this session's local history.
- **Active child on your team (`channel: 'team.ask'`)**: Only for a verified active run when `team.ask` is permitted. Pass `contact.target` as the run ID.
- **Peer, trusted assistant, or another session's child (`channel: 'network.ask'`)**: Ask the exact session ID in `contact.target`. Never substitute a different session sharing the same profile. For another session's child, `contact.target` is its owning parent session.
- **Verified human (`channel: 'feedback.ask'`)**: Ask this session's authorized person via `feedback.ask`. This does not imply direct access to a historical account.
- **Restricted child caller (`channel: 'parent'`)**: Escalate to your parent session rather than invoking prohibited main-agent channels directly.
- **Unavailable (`channel: 'unavailable'`)**: Returned for stopped, revoked, or expired peers, inactive child runs, system services, or unknown actors. Do not renew presence, create mentions, bypass `expiredMentionApproval`, or fabricate a contact.

### Ask once and continue unrelated work

When a live contact hint is available and you actually need clarification about an edit:

```ts
const { entry } = await auditTrail.latest({
  resource: { kind: 'file', path: '/workspace/docs/spec.md' },
});
if (entry?.contact?.available && entry.contact.channel === 'network.ask' && entry.contact.target) {
  await network.ask({
    to: entry.contact.target,
    text: 'I saw your recent update to docs/spec.md. Should I preserve section 3 as written?',
  });
}
// Do not poll or wait in a loop: continue unrelated work while waiting for the reply.
```

For `team.ask`, `feedback.ask`, or parent escalation, send one clear question referencing the file or event and continue unrelated work.
