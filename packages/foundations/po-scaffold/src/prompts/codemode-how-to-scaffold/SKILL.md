---
name: codemode-how-to-scaffold
description: 'Create projects, documents and other files from template sets through the scaffold namespace, including Po plugin packages and their features. Use before hand-writing anything a template set covers.'
---

# Scaffold with code mode

The `scaffold` namespace writes files from template sets. A set is a `scaffold.yaml` and the Liquid files it names. Po ships the `po-extension` set for Po plugin packages and the `documents` set for reports and decision records, other packages can register their own (presentations, project layouts), and the person can keep sets on this computer or in a repository. Read `how-to-codemode` for execution guidance and `discover({ namespace: 'scaffold' })` for exact signatures. Related: `@skill:codemode-how-to-lint` checks what you create, and `@skill:codemode-how-to-scaffold-author` saves a new set in Help mode.

## Find the template for a file

Know the file you need but not the template? Ask by path:

```ts
return await scaffold.list({ path: 'packages/x/src/services/foo/index.ts' });
```

Each match carries `set`, `feature`, `variablesSchema` and the inferred `projectPath`; pass them to `previewFeature`, then `add`. The path may be workspace-relative or start inside a package. An empty list means no enabled feature creates that file: write it by hand. Boilerplates are not matched by path.

## Browse every set (3-step contributor discovery)

To discover every active template set and plugin contributor in 3 bounded calls:

1. `brain.node({ id: 'namespace:scaffold', kind: 'all' })` to inspect the namespace, its guides, and connected contributor services.
2. `skills.load({ name: 'codemode-how-to-scaffold' })` to read this guide.
3. Project `scaffold.list()` to compact fields so large catalogs stay well under the `exec` output cap:

```ts
const sets = await scaffold.list();
return sets.map(({ id, label, origin, owner, templates }) => ({
  id,
  label,
  origin,
  owner,
  templates: templates.map(({ name, kind, sourceId, description }) => ({ name, kind, sourceId, description })),
}));
```

Need to check why a set is missing or unavailable? Call `scaffold.list({ status: true })` (or `{ status: true, set: '<id>' }`) for a safe status summary (`active`, `off`, `inert`, `broken`, `not_registered_here`) with `reasonCode` and `recoveryAction`.

`list()` returns only the sets the person allows agents to use. A set they turned off in Settings is absent, and naming it is refused: do not try to work around that, tell the person and let them turn it back on. A repository set replaces a computer set with the same id, which replaces a plugin or built-in one.

`kind: 'boilerplate'` starts something new. `kind: 'feature'` adds files to something that exists. Read the chosen template's `variablesSchema` before calling anything else: use the exact property names, honour each `pattern`, and fill every `required` property. Unknown variables are rejected.

Every call takes an optional `set`, which defaults to `po-extension`. Pass the set's `id` for anything else.

## Po plugin templates (`po-extension`)

| Need                                       | Template                                                              |
| ------------------------------------------ | --------------------------------------------------------------------- |
| New Po plugin package (monorepo)           | `scaffold-po-extension`                                               |
| New private user-owned Po plugin           | `scaffold-po-user-plugin` (see `help-how-to-create-plugin`)           |
| Per-mount state for a scope                | `scaffold-po-root`                                                    |
| Host-neutral logic                         | `scaffold-po-service`, `scaffold-po-service-implementation`           |
| Native agent tool, and its transcript card | `scaffold-po-tool`, `scaffold-po-web-tool-card`                       |
| Code-mode namespace with its skill         | `scaffold-po-codemode`                                                |
| Session hook                               | `scaffold-po-hook`                                                    |
| Slash command                              | `scaffold-po-command`                                                 |
| Service other packages consume             | `scaffold-po-provider`, `scaffold-po-contract`                        |
| HTTP API                                   | `scaffold-po-server-plugin`, `scaffold-po-package-api`                |
| Browser-to-server call                     | `scaffold-po-plugin-method`                                           |
| Hub channel                                | `scaffold-po-channel`                                                 |
| Po Home tab, channel and store             | `scaffold-po-web-plugin`                                              |
| Activity group, slot fill, right-dock face | `scaffold-po-activity`, `scaffold-po-fill`, `scaffold-po-dock`        |
| Settings fields the host draws             | `scaffold-po-settings-section`                                        |
| Settings page or repository panel you draw | `scaffold-po-settings-panel`, `scaffold-po-repository-settings-panel` |
| Hide tools while a state holds             | `scaffold-po-tool-restriction`                                        |
| Skill                                      | `scaffold-po-prompt`                                                  |
| Shared names and copy                      | `scaffold-po-constants`                                               |
| Effect data types and tagged errors        | `scaffold-po-data-type`                                               |
| Plugin template set contribution           | `scaffold-po-template-set`                                            |

## Create

```ts
const input = {
  boilerplate: 'scaffold-po-extension',
  targetFolder: 'layers/metrics',
  variables: {
    packageName: 'po-metrics',
    packageDescription: 'Session metrics for Po',
    packageKeyword: 'session-metrics',
    commandName: 'po-metrics',
    commandDescription: 'Show session metrics',
  },
};
return await scaffold.preview(input);
```

Check `projectPath` and `files`, then call `scaffold.create(input)`. `targetFolder` defaults to the boilerplate's own. For a Po package pick the folder that matches its role: `layers/<layer>` for selectable extensions, `packages/modes` for optional modes. `create` refuses when the project folder exists, or, for a template without its own folder, when any file it writes exists.

Keep the generated `po-lint.config.yaml` extending `po-extension/recommended`. Its route-specific rules require a direct default export, such as `export default defineHook(...)`, with no named exports. If `no-default-export` flags a route, check the package preset before changing the code. See `help-how-to-codemode-plugin` for the authoring convention.

For queued session work, subscribe with session.onAdmissionReady?.(drain) and run the returned unsubscribe in a scope finalizer. Never wait for readiness during startup or poll. For automatic revival use sessions.revive(sessionId, { automatic: true }); respect pauses. Keep a stable requestId per logical admission and never retry side effects. See session-admission-boundary in the recommended preset.

## Add a feature

```ts
const input = {
  feature: 'scaffold-po-service',
  projectPath: 'layers/metrics/po-metrics',
  variables: { serviceName: 'idlePolicy', serviceDescription: 'Decide whether an idle session should stop' },
};
const plan = await scaffold.previewFeature(input);
return plan.existingFiles.length ? plan : await scaffold.add(input);
```

`add` needs `projectPath` to exist. It writes only missing files and lists the rest in `skippedFiles`. Existing files are never merged or overwritten, so edit a skipped file yourself when the feature has to change it.

For `scaffold-po-hook`, supply `eventName`, `hookName` and `hookDescription`. The name is a stable kebab-case identity of at most 64 characters, not the event name. The description explains its purpose in one nonblank line of at most 240 characters. Like `contractDescription`, it starts with an ASCII letter or digit and uses only letters, digits, spaces and `.,;:!?()/-`, so it renders safely as a string. For example:

```ts
return await scaffold.add({
  feature: 'scaffold-po-hook',
  projectPath: 'layers/metrics/po-metrics',
  variables: {
    eventName: 'agent_settled',
    hookName: 'record-session-metrics',
    hookDescription: 'Record session metrics after the agent settles',
  },
});
```

The route stays `hook/agent-settled.server.ts`; the service and test stay `agentSettledHook`. Keep one hook per event per package. The generated declaration includes `name`, `description`, `event` and `handle`.

## Reports and decision records (`documents`)

A deliverable for the person belongs in this session's artifact folder, not the checkout. Pass `destination: 'artifact'`:

```ts
return await scaffold.create({
  set: 'documents',
  boilerplate: 'report',
  destination: 'artifact',
  variables: { title: 'Q3 onboarding drop-off', question: 'Why did onboarding completion fall in Q3?' },
});
```

Paths come back as `artifact:<path>`; reply with that reference so the person can open it. `decision-record` takes `title` and an optional `status`. Artifact writes refuse an existing file, never touch `git status`, and are not queued for lint review. A set that registers its own writer cannot write to the artifact folder.

## After writing

- `list`, `preview` and `previewFeature` are read-only. `create` and `add` write to the session checkout, or with `destination: 'artifact'` to the session's artifact folder, without asking.
- Follow the returned `instruction`. It is the template's own guidance on what to replace and how to check it.
- Generated files hold placeholder content. Replace it. For a Po package, run `pnpm install` for a new package, then its lint, typecheck, test and build targets and a Po Lint preflight (`lint.check({ files: createdFiles, mode: 'preflight' })`). Rendering files is not proof they build.
- Every file renders before the first write, so a bad variable leaves nothing behind. Check `incomplete` after every `create` or `add`. If it is true, inspect `createdFiles` and compare with the preview before writing again. Do not retry blindly or overwrite existing files.
- If a workspace `preview`, `previewFeature`, `create`, or `add` fails with `[scaffold_destination_unavailable]`, this host does not provide confined checkout writes. If the template supports `destination: 'artifact'`, render it to the artifact folder and place the files with session file tools (or the shell where available); for workspace-only templates, run the scaffold in a checkout with confined writes.
- Close with a short report: which files were created, which were preflighted and the result, which generated tests ran, and what placeholder work remains.
- When the same shape keeps coming up and no set covers it, suggest saving one. The person needs Help mode: `scaffoldAuthor` exists only there.
