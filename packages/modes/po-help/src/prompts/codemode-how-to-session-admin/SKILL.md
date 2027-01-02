---
name: codemode-how-to-session-admin
description: 'In Help mode, request human approval to create an independent session or trusted assistant, or to change the domains of another open session, without coordinator privileges.'
---

# Create a session or change its domains with `sessionAdmin`

`sessionAdmin` exists only in Help mode, only for the foreground main agent, and only on supported hosts. It lets a non-coordinator main agent propose an independent session without changing `sessions.start()` coordinator restrictions. Run `discover({ namespace: 'sessionAdmin' })` for current signatures.

## Discover authorized destinations

Call `sessionAdmin.listWorkspaces()` before targeting another workspace. It returns only authorized `{ id, name }` entries. Never pass arbitrary folder paths.

```ts
const workspaces = await sessionAdmin.listWorkspaces();
return workspaces;
```

## Request session creation

Call `sessionAdmin.create({ name, workspaceId?, profile?, assistant?, prompt? })`. Only `name` is required.

- `workspaceId`: defaults to this session's current workspace. Pass an explicit `id` from `listWorkspaces()` when targeting another workspace or when the destination is ambiguous.
- `profile`: defaults to the target workspace's normal profile selection. Pass an explicit profile name if selection is ambiguous or a specific profile is required.
- `assistant`: defaults to `false` (an ordinary session). Setting `assistant: true` requests a trusted assistant that can operate autonomously.
- `prompt`: optional initial message. Omit it to create an idle session with no initial message. Very large inputs that cannot be reviewed in full are refused.

### Ordinary session in the current workspace

```ts
return await sessionAdmin.create({
  name: 'Release Notes',
});
```

### Trusted assistant in a target workspace with an initial prompt

```ts
return await sessionAdmin.create({
  name: 'Frontend Developer',
  workspaceId: 'workspace-id',
  profile: 'developer',
  assistant: true,
  prompt: 'Review the frontend test failures.',
});
```

## Change another session's domains

Find the target with `listSessions()`, then call `setDomains({ sessionId, domains })`. Only open sessions the host owner started are listed. Open a dormant session first. To change this session's own domains, the person uses its domain picker.

```ts
return await sessionAdmin.setDomains({ sessionId: 'session-id', domains: ['development', 'design'] });
```

- `domains` replaces the whole selection. Include the domains to keep. `[]` clears them all.
- An unknown name is refused before anyone is asked, and the error lists the domains that session can use.
- The host owner sees the domains before and after. If that session's domains change before the decision, Po refuses the stale approval and changes nothing.
- `status: 'accepted'` means the session admitted the switch. It may apply after that session's current work, so do not report it as already applied. `unchanged` means it already had those domains.
- This changes one session only. To edit which plugins a domain contains, see `help-how-to-domain`.

## Pending approvals and stale requests

The waiting rules below also apply to `setDomains()`. All `sessionAdmin.create()` requests require a host-owner decision and remote device verification per static policy, reviewing the exact resolved name, workspace, profile, trusted status, and full initial prompt (or "No initial prompt.").

- When approval is queued, `sessionAdmin.create()` throws `ApprovalPendingError`. **Stop the script and end your turn immediately.** Po resumes automatically after the person decides. Never poll, sleep, or re-call `sessionAdmin.create()` while an approval is pending.
- If the destination workspace, profile, or session settings change before replay, Po refuses the stale approval and creates nothing. Re-check with `listWorkspaces()` and request fresh approval.
- If Help mode is disabled before execution, the request is refused.

## Outcomes and partial failures

`sessionAdmin.create()` returns:

```ts
{
  sessionId: string;
  created: true;
  assistant: 'confirmed' | 'not_requested' | 'unconfirmed';
  prompt: 'sent' | 'not_requested' | 'not_sent' | 'unconfirmed';
}
```

Once `created: true` is returned, **the session already exists** with `sessionId`. Always report `sessionId` and the exact step outcomes to the person:

- `assistant: 'unconfirmed'`: the session was created, but trusted assistant designation could not be confirmed, so any requested initial prompt was not sent (`prompt: 'not_sent'`). Report `sessionId` and stop; do **not** call `sessionAdmin.create()` again.
- `prompt: 'not_sent'` or `prompt: 'unconfirmed'`: the session was created (and trusted status confirmed if requested), but the initial prompt was not sent or delivery could not be confirmed. Report `sessionId` and stop; do **not** recreate the session or blindly resend the prompt.

## Mistakes to avoid

- Calling `sessionAdmin` from a subagent or background script: refused. Use the foreground main agent.
- Retrying `sessionAdmin.create()` after `ApprovalPendingError` or after a partial failure: wait for the human decision, or report the existing `sessionId` and stop.
- Passing filesystem paths instead of an authorized `workspaceId` from `listWorkspaces()`.
