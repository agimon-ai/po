---
name: codemode-how-to-profile-objectives
description: Read the selected profile's reporting objectives and ask the host owner to approve a full replacement through the profileObjectives namespace. No Help mode needed.
---

# Use profileObjectives

`@codemode:profileObjectives` reads and proposes the measurable objectives of the profile this session uses. Only the main agent can use it. For another profile, use @skill:codemode-how-to-profile-admin.

1. Read first. Keep the `revision` you get back:

```ts
return await profileObjectives.read();
```

`objectives: null` means none are set. It does not mean a target of zero.

2. Propose the whole list. `set` replaces every objective, so include the ones you are keeping, unchanged:

```ts
const { name, revision, objectives } = await profileObjectives.read();
return await profileObjectives.set(name, revision!, [
  ...(objectives ?? []),
  {
    id: 'inbox',
    measure: 'Inbox sweeps',
    unit: 'sweeps',
    target: 2,
    window: { period: 'daily', timeZone: 'Australia/Sydney' },
    doneCondition: 'Every new request is classified',
    requiredEvidence: 'Report reference',
  },
]);
```

Give each objective either a `window` or a `deadline` with an explicit offset, never both. Keep an ID stable while its meaning stays the same. Ask the person for a missing target or done condition instead of inventing one.

3. The host owner approves the exact list. Continue other authorized work while it waits. Silence is not approval, and approved criteria do not authorize any action.
4. If the revision moved, nothing was saved. Read again and ask again. After a disconnect, read before you retry.
5. Pass `null` only when the person asks to remove every objective.

Reapply the profile before the new criteria count. Then only the trusted assistant's main agent reports progress, with `objectives.status()` and `objectives.record()`. If that namespace is missing, `brain.related({ id: 'namespace:objectives' })` says why.

Review placement in Profile > Organization or the Org Chart inspector. Check @skill:codemode-how-to-intelligence for evidence. Team rules require Help and @skill:codemode-how-to-objective-admin.
