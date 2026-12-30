---
name: codemode-how-to-prompt-overrides
description: 'Read background model prompts and their host or workspace overrides through prompts, validate strict Liquid templates, and in Help mode propose or reset overrides through promptAdmin with owner approval.'
---

# Background model prompt overrides with `prompts` and `promptAdmin`

Po lets you customize the editable instructions for background model prompts (wake checks, autocompact summaries, voice checks, reviews, and goal review) without touching the required output contract that code enforces.

## Prompt ids and variables

Prompt ids are dotted lowercase names with dashes (`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`).

| Prompt id                | Package          | Variables                                                                       |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------- |
| `wake.steering`          | `po-wake`        | `slot`, `hasDue`, `hasPlanned`, `coordinationAllowed`, `attempt`, `maxAttempts` |
| `wake.steering-retry`    | `po-wake`        | `slot`, `hasDue`, `hasPlanned`, `coordinationAllowed`, `attempt`, `maxAttempts` |
| `wake.wrap-up`           | `po-wake`        | `slot`, `hasDue`, `hasPlanned`, `coordinationAllowed`, `attempt`, `maxAttempts` |
| `wake.legacy`            | `po-wake`        | `slot`, `hasDue`, `hasPlanned`, `coordinationAllowed`, `attempt`, `maxAttempts` |
| `wake.legacy-retry`      | `po-wake`        | `slot`, `hasDue`, `hasPlanned`, `coordinationAllowed`, `attempt`, `maxAttempts` |
| `voice.correction`       | `po-voice`       | none                                                                            |
| `voice.admission`        | `po-voice`       | none                                                                            |
| `autocompact.checkpoint` | `po-autocompact` | `pass`, `toolRecovery`                                                          |
| `autocompact.child`      | `po-autocompact` | none                                                                            |
| `review.base`            | `po-review`      | listed by `prompts.read('review.base')`                                         |
| `review.history`         | `po-review`      | listed by `prompts.read('review.history')`                                      |
| `goal.complete`          | `po-goal`        | listed by `prompts.read('goal.complete')`                                       |
| `goal.block`             | `po-goal`        | listed by `prompts.read('goal.block')`                                          |
| `goal.resume`            | `po-goal`        | listed by `prompts.read('goal.resume')`                                         |

Always call `prompts.read(id)` to inspect the current `variables`, `sample` values, `defaultTemplate`, and `lockedSample` for any prompt.

## What is locked

Every prompt has two parts:

1. **Editable instructions**: the default template, `default + override` when `mode` is `append`, or `override` alone when `mode` is `replace`.
2. **Locked contract**: always appended last by code. It carries the required output shape, schema, examples, and safety rules. Overrides cannot edit or remove the locked contract.

## Layer order and workspace scope

Overrides live under the root `prompts:` key in YAML config:

```yaml
prompts:
  wake.steering:
    mode: append # append | replace
    template: |
      {% if hasDue %}
      Treat overdue items as urgent.
      {% endif %}
    baseVersion: 1
```

`template` may be a string or a YAML list of lines. Each file may declare at most 32 prompt ids, and each template is limited to 64 KiB.

Precedence is:

1. Host `~/.po/config.yaml` (wins over workspace and applies to every session on the host)
2. Workspace `<repoRoot>/.po/config.yaml` (affects only sessions in that workspace, unless a host override exists for the same id)
3. Built-in default

`prompts` is not merged by `mergePoConfigs`; the `PO_MODEL_PROMPTS_CONTRACT` (`po/model-prompts`) session service reads the raw host and workspace layers directly.

## Strict Liquid subset

Templates run in a strict Liquid subset:

- Allowed tags: `if`, `elsif`, `else`, `unless`, `for`, `break`, `continue`, `comment`, `raw`.
- Allowed filters: `default`, `join`, `size`, `upcase`, `downcase`, `strip`.
- Only variables declared for that prompt id are allowed.
- Disallowed: `__proto__`, `prototype`, `constructor`, `${`, and templates over 64 KiB. Loops are bounded.

Run `prompts.validate({ id, template })` before proposing a write.

## Reset, fallback, and stale overrides

- **Reset**: remove the prompt id from `config.yaml`, or call `promptAdmin.reset({ scope, id })` (or `promptAdmin.set({ scope, id, value: null })`).
- **Fallback**: if an override is empty or fails validation or rendering, Po falls back to the built-in default and reports `effective.source: 'fallback'`.
- **Stale**: each prompt has an integer `version`, and overrides record `baseVersion`. When `baseVersion < version`, the override still applies, and `prompts.list()` and `prompts.read(id)` set `stale: true` with a `staleNote` explaining how to compare against `defaultTemplate` and update.

## Read (any session)

- `prompts.list()` lists every registered prompt, its active source (`default`, `host`, or `workspace`), mode, and stale or invalid status.
- `prompts.read(id)` returns `variables`, `sample`, `defaultTemplate`, `lockedSample`, both config layers, the rendered `effective` prompt, and `staleNote` when stale.
- `prompts.validate({ id, template })` checks a template against the strict Liquid subset and the prompt's declared variables.

## Change (Help mode only)

`promptAdmin` is available only in Help mode, only to the main assistant, and only when the host service reports `writable: true`.

- `promptAdmin.set({ scope: 'host' | 'workspace', id, value: { mode: 'append' | 'replace', template } | null })` proposes an override or clears it with `null`.
- `promptAdmin.reset({ scope: 'host' | 'workspace', id })` proposes removing an override.

Approval rules:

- Every write requires human owner approval (`requirement: 'human'`, `ownerOnly: true`).
- The approval card shows the full effective prompt with the locked section marked, before and after values, and which sessions the change affects.
- Gate prompts (`goal.*` and `review.*`) show a warning on the approval card because they affect how Po approves goal completion, allows operations, or reports lint findings.
- Approved writes are recorded in the audit trail (`producer: 'po-wake/promptAdmin'`, `kind: 'prompt-override'`).
- If the config file changed between reading and approving, nothing is written and the call returns `"Read again and propose again. Nothing ran."`.

## Example

```js
const current = await prompts.read('wake.steering');
const template = '{% if hasDue %}Prefer waking when a due item is waiting.{% endif %}';
const check = await prompts.validate({ id: 'wake.steering', template });
if (!check.ok) throw new Error(check.error);

// In Help mode, from the main assistant, propose a workspace-scoped override for owner approval:
return await promptAdmin.set({
  scope: 'workspace',
  id: 'wake.steering',
  value: { mode: 'append', template },
});
```

For background model tier assignment and fast-tier prompt writing tips, see `codemode-how-to-model-tiers`.
