---
name: codemode-how-to-environment-admin
description: Use environmentAdmin in Help to inspect environments and request owner-approved changes.
---

# Manage environments in Help

Start with `return await environmentAdmin.list();` in exec. Use profile IDs, not display labels. To read a declared nonsecret override, use `inspect({profileId, caller, key})` with the declaring plugin as caller. No override does not imply no fallback.

Only the foreground main agent requests changes. For example, after confirming intent, run `return await environmentAdmin.create({key: 'work', label: 'Work'});`. Each write needs a separate host owner decision. A pending request is not a commit. Wait for the outcome, then read again. If stale, review the new target and impact before requesting fresh approval. Do not duplicate or bypass a refusal.

A preference change affects sessions following it. Resetting a setting can expose the Default value. Retirement is permanent and only for unused environments. Never pass secrets, tokens or sign-in data. Only a person signs in or switches a session.
