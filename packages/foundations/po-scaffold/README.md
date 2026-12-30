# @agimon-ai/po-scaffold

Template sets for projects, documents and Po plugins: a code-mode namespace, a registry other packages extend, and Settings pages.

Select `@agimon-ai/po-scaffold` through Po's package composition. It requires Node.js 24 or newer; optional Pi peer compatibility is declared in [package.json](package.json).

## Use

Use an agent in a Code Mode session. The agent calls the `scaffold` namespace from `exec`:

```ts
const plan = await scaffold.preview({
  boilerplate: 'scaffold-po-extension',
  targetFolder: 'layers/metrics',
  variables: {
    packageName: 'po-metrics',
    packageDescription: 'Session metrics for Po',
    packageKeyword: 'session-metrics',
    commandName: 'po-metrics',
    commandDescription: 'Show session metrics',
  },
});
```

`list()`, `preview()` and `previewFeature()` are read-only. `create()` writes a new project and refuses an existing folder; `add()` writes a feature's missing files into an existing folder and skips files that exist. Every call takes an optional `set`, defaulting to the built-in `po-extension`.

`list({ path })` returns every enabled feature that creates that file, with its inferred `projectPath`. The built-in `documents` set has `report` and `decision-record`; create them with `destination: 'artifact'`, which writes exclusively into the session's artifact folder and returns `artifact:<path>` references. A session without a checkout can still write artifacts; workspace writes there refuse.

## Verify

Return the `plan` from the example above. Expect a preview listing the project path and proposed files, with nothing written.

## Template sets

A set is a `scaffold.yaml` and the Liquid files it includes. Sets come from up to five places, and a later one replaces an earlier one with the same id:

1. Built in: `po-extension`, in `templates/po-extension`.
2. Plugins: registered at runtime through the host's `po/scaffold` service.
3. The host: `<Po home>/scaffolds/<id>` on a computer, or the person's org on a hosted service.
4. The person's own, on a hosted service only.
5. A repository: `<repository>/.po/scaffolds/<id>`.

Each scaffolds folder may hold a `settings.json`, `{ "disabled": [id], "enabled": [id] }`, written by the Settings pages. A set turned off is hidden from agents. The levels fold in the same order: a person's `enabled` turns back on, for their own sessions, a set their org turned off, and a repository's turns back on, there only, a set either turned off.

A hosted service binds `po/scaffold-tenancy` (`SCAFFOLD_TENANCY_CONTRACT`) at host scope. It turns a verified person, the API caller or the session's recorded starter, into their org's folder (only while they are a member) and their own. po-scaffold asks it on every call and only reads and writes there; a computer binds nothing and keeps its single host level.

The engine renders with confined liquidjs (`include`, `render`, and `layout` tags are disabled), validates variables against each template's JSON Schema, and writes workspace files through the optional `po/confinedWrite` capability (`PO_CONFINED_WRITE_SERVICE`) so checkout writes never follow symlinks or auto-create missing roots. When a host does not provide `po/confinedWrite`, the `scaffold` namespace still mounts for `destination: 'artifact'`, while workspace calls fail closed with `[scaffold_destination_unavailable]`. User sets are read only through regular files found inside their folder, so a symlink cannot pull in a file from elsewhere. On a local computer, mutations are serialized with a local fenced lease; on hosted Cloudflare deployments, per-tenant Durable Object authority serializes mutations. In this repository `templates/po-extension` is a symlink to this package's folder, so `pnpm exec scaffold-mcp` keeps reading the same files.

### Register a set from another package

Scaffold a contributor set with `scaffold-po-template-set` (from `po-extension`), or follow `po/scaffold` (`SCAFFOLD_REGISTRY_CONTRACT`) from a host root and register a set with its own reader. A set may stand alone or declare `extends: <baseId>` to add templates on top of a built-in set. A set that produces something other than text, such as a presentation, passes `write`: it receives the rendered files, writes what it likes through its own means, and returns the paths it created.

For a user-authored plugin, include `"templates"` in `package.json` `"files"` and declare `"@agimon-ai/po-scaffold": "^..."` in `peerDependencies` or `dependencies`. For a workspace monorepo package, declare a workspace dependency on `@agimon-ai/po-scaffold` and register the package in Cloudflare `GLOBAL_PACKAGES` / `ownerPackages` when hosted parity is needed.

```ts
import { SCAFFOLD_REGISTRY_CONTRACT } from '@agimon-ai/po-scaffold';

// Inside a host root's Effect.gen, with `const scope = yield* PO_SERVER_SCOPE_CONTRACT`.
const stop = scope.follow(SCAFFOLD_REGISTRY_CONTRACT, (registry) => {
  const registration = registry.register(
    {
      id: 'slides',
      label: 'Slide decks',
      description: 'Presentations from an outline',
      readTemplate: (file) => readPackageResource(import.meta.url, `templates/slides/${file}`),
      write: async (output, signal) => buildDecks(output, signal),
    },
    '@acme/po-slides',
  );
  return () => registration.dispose();
});
yield * Effect.addFinalizer(() => Effect.sync(stop));
```

Ids are kebab-case and unique among registered sets; a second registration of the same id throws.

### Destinations, binary files and plans

- A template's optional `destinations` (`workspace`, `artifact`, `space`) says where it may be created. Absent, it is `workspace` and `artifact`. A single-file boilerplate that lists `space` appears in Space under New, From template.
- `readTemplate` may return a `Uint8Array` for a binary file such as a workbook. Bytes are copied as they are and never rendered; `scaffold.yaml` must be text.
- `createScaffoldTemplates(...).plan(input, signal)` renders a boilerplate with the checks `create` runs and writes nothing, so a caller can publish the files itself. `scaffoldLibraryFor(plugin, fs, options)` gives a package the same library the Settings pages and the `scaffold` namespace read.
- Case filters keep the letters and numbers of any script, so `{{ title | kebabCase }}` names a file for a Chinese or Vietnamese title. A name with no letter or number is refused.

### Authoring and Settings

- In Help mode, sessions also get `scaffoldAuthor`, which saves, reads and removes host, personal and repository sets. Po asks the person to approve every save and remove. See `codemode-how-to-scaffold-author`.
- Settings > Templates lists every set the host sees, turns each on or off and removes host sets after showing what agents get instead. A host or personal switch also governs the Space picker; a repository switch reaches only agents in that repository. On a hosted service the list switches change the person's own sessions, and a set's page also carries the org-wide switch. Each repository's settings carry the same panel for its own choices and `.po/scaffolds` sets. Changes go through the host's passkey step-up.

## Help

The published package includes `llms.txt`, `src/prompts/codemode-how-to-scaffold/SKILL.md` (pinned) and `src/prompts/codemode-how-to-scaffold-author/SKILL.md` (pinned in Help mode), each declared through its `resource/*.server.ts` route.

## Host integration

The root exports the registry, library and rendering factories. Native server and Po Home entries are available at `@agimon-ai/po-scaffold/extensions/server` and `@agimon-ai/po-scaffold/extensions/web`.

Extension authors should follow [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for routed source layout and lifecycle rules.

## Development

Run this package's `build`, `typecheck`, `test`, and `lint` scripts from its directory. The template rendering contract also checks the private plugin against Po Lint in a temporary workspace. Build `@agimon-ai/po-core`, `@agimon-ai/po-lint`, and its rule plugin first, then run:

```bash
node --test packages/foundations/po-scaffold/templates/po-extension/tests/scaffold.test.mjs
```

Run that command from the repository root.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
