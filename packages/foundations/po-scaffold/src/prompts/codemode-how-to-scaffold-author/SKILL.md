---
name: codemode-how-to-scaffold-author
description: 'Save or remove host, personal and workspace template sets through the scaffoldAuthor namespace, in Help mode and with the person approving each change. Use when the person asks Po to define a reusable template.'
---

# Author template sets with code mode

`scaffoldAuthor` exists only in Help mode. It saves, reads and removes the template sets people keep, at one of three scopes:

- `host`: on a computer, every repository on it; on a hosted service, everyone in the person's org.
- `personal`: only the sessions this person starts, in every org they work in. Offered on a hosted service only; `scaffoldAuthor.scopes()` lists the scopes this session can save to.
- `workspace`: this repository, in its `.po/scaffolds`.

The `scaffold` namespace then offers them to every later session the scope reaches. Read `@skill:codemode-how-to-scaffold` for how sets are used and `discover({ namespace: 'scaffoldAuthor' })` for signatures.

Propose a set when the same shape of files keeps being written by hand. Never save, remove or turn on a set without the person: describe the set, then let the approval card carry the decision.

## Before saving

1. Ask where the set belongs if the person has not said. A set that only makes sense in one repository is `workspace`. A habit of their own is `personal` where `scopes()` offers it, else `host`. On a hosted service, `host` reaches the whole org: save there only when the person says the team should have it.
2. Check the id with `scaffoldAuthor.list()`. Saving an existing id at the same scope replaces that set. A set with the same id at a lower level (built in, plugin, org, then personal) is not changed, it is replaced for agents by yours, and `list()` shows that as `overrides`. Say so to the person before you shadow one.
3. To change an existing saved set, `read({ scope, id })` it first and save the edited files back. Never rebuild a set from memory.
4. To customize a single template from an existing built-in or plugin set without copying the whole set, call `scaffoldAuthor.read({ set, template, kind? })` to extract a single-template overlay draft (`extends: <set>`) ready to edit and save. Pass `kind: 'boilerplate' | 'feature'` when a set defines both with the same name. Binary templates cannot be extracted into text overlays.

## The files

`files` maps set-relative paths to text and must include `scaffold.yaml`:

```yaml
boilerplate:
  - name: meeting-notes
    description: Notes for one meeting, with attendees and actions.
    targetFolder: notes
    folder: '{{ date }}-{{ title | kebabCase }}'
    variables_schema:
      type: object
      properties:
        title: { type: string }
        date: { type: string, pattern: '^\d{4}-\d{2}-\d{2}$' }
      required: [title, date]
      additionalProperties: false
    includes:
      - README.md
    instruction: Fill in the attendees and actions.
features: []
```

- Each include names a template file; `README.md` is read from `README.md.liquid`, else `README.md`. `src->target` renames the output, and `?key=value` writes it only when a variable equals that value.
- Liquid has the variables and the `camelCase`, `pascalCase`, `kebabCase`, `snakeCase`, `upperCase` filters. Strict mode: an unknown variable or filter fails the render.
- `destinations` lists where a template may be created: `workspace`, `artifact`, `space`. Without it a template is offered for `workspace` and `artifact`. Add `space` to a boilerplate that writes exactly one file to list it in Space under New, From template.
- `folder` is the new project's folder below `targetFolder`. Without it a boilerplate writes straight into `targetFolder` and refuses if any file exists.
- `label` and `description` come from the draft and are written into `scaffold.yaml` for you. `settings.json` is reserved.
- Limits: 200 files, 256 KiB each, 2 MiB in total. Paths stay inside the set.

## Saving and removing

```ts
return await scaffoldAuthor.save({
  scope: 'workspace',
  id: 'meeting-notes',
  label: 'Meeting notes',
  description: 'One folder per meeting',
  files,
});
```

- Every `save` and `remove` waits for the person to approve it. Do not batch several sets into one script hoping for one approval, and do not retry a refused call: ask what they would like instead.
- If a pending approval already exists for the same scope and set, `save` or `remove` fails with `[scaffold_pending_exists]`. To replace it with a revised draft, withdraw the pending request first with `approval.withdraw({ id })` (see `@skill:codemode-how-to-approval`) before calling `save` or `remove` again.
- The card shows counts, what the set extends, replaces or overrides and whether it is active after saving, then every added, changed and removed path, the overlay's own raw files and one rendered sample. Pass `sampleVariables` for the sample; without them the template's schema `example` or `default` values are used, else no sample is shown. A card over its size limit is refused: split the set.
- Approval is bound to the set as it was when the card was built. If the set, its folder or what it overrides changes before the commit, the call refuses with `[scaffold_changed_since_approval]` and changes nothing: ask again.
- Only one save or remove of a set runs at a time. Another one refuses at once with `[scaffold_locked]`. On a local computer, a single-host fenced lease protects `.scaffolds`; on a hosted Cloudflare service, per-tenant Durable Object authority serializes mutations across workers. If a local save was interrupted and left a stale lock, wait for lease expiry or ask the person to remove the lock folder.
- Plugin template sets are admitted at `host.scope === 'host'` only; user-authored sets saved through `scaffoldAuthor` are confined to regular files inside their scope folder and rendered with confined Liquid (`include`, `render`, and `layout` tags are forbidden).
- `save` checks `scaffold.yaml` and that every included file is present before writing, then swaps the whole set in at once. After saving, `scaffold.preview` one template with real variables to prove it renders.
- `remove` deletes the folder and its files. Only host, personal and workspace sets can be removed. Built-in and plugin sets are turned off in Settings, by the person.
- Agents cannot turn sets on or off. Point the person to Settings, Templates (this computer, or their org and themselves on a hosted service) or the repository's Templates panel.
- When Help mode ends, `scaffoldAuthor` disappears mid-session and calls fail. Finish the change or tell the person what is left.
