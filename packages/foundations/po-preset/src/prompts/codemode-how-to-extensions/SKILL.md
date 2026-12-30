---
name: codemode-how-to-extensions
description: 'Find workspace extension layers this session has not loaded, and turn one on for this session with the person approving, through the extensions namespace. Use when a task needs a capability a declared but unselected layer offers.'
---

# Turn on a workspace layer for this session

A workspace's `.po/presets.yaml` can declare layers its current preset does not select. Their packages stay off to keep the session lean. Find them with `extensions.list` before telling the person a task cannot be done, and turn one on with `extensions.enable` instead of asking them to switch presets.

On Po Cloud, only sessions started with a named preset offer layers, and only packages the owner or org already enabled count. A layer naming none of them is not listed.

## List

- `extensions.list()` returns every layer this workspace offers, with its package names.
- `active: true` means the layer loads in this session now, through the preset or an earlier approval.
- `approvable: false` means Po could not measure a package build. Ask the person to run `po sync`, then list again. Packages linked from an editable source checkout are never measured, so a checkout run cannot approve them; tell the person instead of retrying.

## Turn on

- `extensions.enable({ layer })` asks the person, then loads that layer's packages in this session only. The preset, `presets.yaml` and other sessions do not change.
- Session-only activation does not install services in the parent workspace. If the workspace does not provide a workspace-declared implementation, its local fallback stays in this session. Look for `session-local-fallback` in `brain.services()` and reload that copy at session scope only.
- The call returns a pending approval, not a result. Stop and wait: the outcome arrives as a message after the person answers, and the approved call runs once by itself. Never call it again while it is pending.
- Ask for the one layer the task needs, and say why in your reply.
- The person approves the exact builds they see. If a package is rebuilt before or after approval, the layer stops loading and you must ask again.
- An already active layer returns at once without asking.
- After approval the layer's tools and skills appear on the next request. On a local Po the web and phone apps also pick up its panels. Packages that need a new MCP server set may need the session reopened.
- The approval survives a reopen of this session while the builds stay the same.

## Turn off

- `extensions.disable({ layer })` stops a layer this session turned on, with no approval. Its tools and skills go away. Anything its packages already did, such as files written, remains. Do it when the task that needed it is done.
- A layer the preset selects cannot be turned off here.
