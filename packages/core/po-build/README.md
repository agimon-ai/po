# @agimon-ai/po-build

Folder-convention scanner and build presets for Po extensions.

An extension declares what it contributes by where its files sit. This package reads that tree and hands the result to the generators and bundler presets, so a package keeps no parallel registry of its own contents.

See [Extensions](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for authoring and [Lifecycle](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#lifecycle) for ownership after mounting.

## Scanning

```ts
import { scanExtensions } from '@agimon-ai/po-build';

const graph = scanExtensions({ packageDir: process.cwd() });
for (const entry of graph.entries) console.log(entry.scope, entry.side, entry.surface, entry.name);
for (const notice of graph.notices) console.warn(notice.path, notice.message);
```

The scan is filesystem in, data out. It walks directories rather than globbing, which is what keeps parenthesised group folders safe: tsdown's globber reads a bare `(name)` as an extglob group, and a walk never sees a pattern at all.

An unrecognized folder becomes a notice and its subtree is skipped. Filesystem errors still propagate; scan notices are not a guarantee that IO cannot fail.

## What a path declares

```text
src/extensions/<scope>/(side)/<surface>/<name>[.<target>][.<platform>].<ext>
```

| Axis     | Read from                                                          |
| -------- | ------------------------------------------------------------------ |
| scope    | `workspaces/` and `sessions/` nesting below the root               |
| side     | the `(backend)` or `(frontend)` group folder                       |
| gate     | a `mode/<id>/` or `domain/<id>/` container folder                  |
| surface  | the folder directly holding the file, such as `tool/`              |
| route    | folders below a routed surface, with `[param]` and `[...catchAll]` |
| name     | the first filename segment                                         |
| target   | filename segments between the name and the platform                |
| platform | a trailing filename segment naming a platform for that side        |

`_private` folders are never scanned. `*.test.*`, `*.spec.*` and `*.stories.*` are excluded everywhere.

If a scan reports an unrecognized folder, check its name against the layout above and rescan before building.

## Options

The scan accepts overrides for its root, side names, platforms, and managed generated-entry names:

```ts
scanExtensions({
  packageDir,
  root: 'src/extensions',
  sides: { backend: 'backend', frontend: 'frontend' },
  platforms: { backend: ['server', 'mcp'], frontend: ['web', 'native', 'ios', 'android', 'desktop'] },
  generatedEntries: ['pi', 'server', 'web', 'native', 'mcp', 'client', 'client.native'],
});
```

## Platforms and targets

The build emits four hosts: `server` and `mcp` from `(backend)`, and `web` and `native` from `(frontend)`. `ios`, `android`, and `desktop` are authorable but have no build target, so a file naming one produces a notice and is not emitted.

Author every routed file with an explicit platform suffix. The server and Po Home retain an unsuffixed fallback with a diagnostic; `mcp` and `native` never use that fallback: they read only files that name them, because an unsuffixed backend file may reach the whole server and an unsuffixed frontend file may use the DOM. `native` reads `tool/`, `tab/`, `slot/`, `fill/`, `channel/`, `activity-group/`, `setting/`, `lifecycle/`, and `store/`, and writes the same contribution fields as Po Home for them, because the Po phone app reuses Po Home's plugin registry.

`isBrowserFile` and `isNativeFile` (from `@agimon-ai/po-build/browserFile`) classify a package-relative path without reading it. A `(frontend)` path whose filename names `native` anywhere between its name and extension, including `.native.stories.tsx`, is native; every other `(frontend)` path is browser code. Lint rules use these to apply browser and native rules to the right files.

## Generating

`generateExtension` scans the authored tree, renders an entry for each host it contributes to, and writes build inputs beneath ignored `generated/`. A target with no contributions produces no entry, and removing a target deletes its obsolete generated entry.

```ts
import { generateExtension } from '@agimon-ai/po-build';

const { targets, changed, notices } = generateExtension({ packageDir });
```

Without a `target` option it generates `server`, `web`, and `native`. The native entry, `generated/native.ts`, exports `nativePlugin = defineNativePlugin({...})` from `@agimon-ai/po-core/native`.

Normal builds generate missing or stale entries, including in CI. Pass `check: true` only for an explicit write-free freshness check. Generated files are disposable build output and are not committed.

## The tsdown preset

```ts
// tsdown.config.ts, the whole file
import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(poExtension());
```

The preset generates entries while the config loads because tsdown needs its entry map before building. It builds Node host entries and public `src/exports` modules, then bundles routed frontend contributions separately to `dist/extensions/web.mjs`. The browser bundle keeps bare package imports external so Po Home supplies shared React and store singletons. It also emits local `?url` assets and `?worker&url` worker chunks.

When a package has `.native` contributions, the preset adds a third config that bundles `generated/native.ts` to `dist/extensions/native.mjs`: ESM, `platform: 'neutral'`, every bare import external, typechecked under `tsconfig.native.json`. Its `po-unistyles-babel` transform runs the `react-native-unistyles` Babel plugin (`{ root: 'src' }`) over `.ts` and `.tsx` files under the package's own `src` that mention `react-native`, before rolldown strips the TypeScript. po-build does not depend on Babel or Unistyles: it loads `@babel/core` and `react-native-unistyles/plugin` from the extension package with `createRequire`, and fails with a message naming both when either is missing. This file bundle is not yet a mounted composition; the `po` CLI builds signed native publications and checks their imports against the native host module list (see [Native](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#native)).

Native component libraries reuse the same transform: `import { unistylesBabel } from '@agimon-ai/po-build/tsdown'` and add `unistylesBabel(import.meta.dirname)` to their own tsdown `plugins`.

The build synchronizes `poServer`, `poWeb`, `poNative`, explicit MCP metadata, and generated host exports in `package.json`, and removes the retired Pi extension export. `poNative` holds `pluginId`, the frame types its `.native` channels claim, `client: './dist/extensions/native.mjs'`, and the scopes it contributes to; the build also writes the `./extensions/native` export. `poWeb` and `poNative` describe disjoint files, because Po Home never reads `.native` files. Keep package-specific public entries with the preset `entry` option, use `exportsDir` for a nonstandard public-export root, and set `pluginId` when the historical Po Home id differs from the package-derived default.

Packages with a frontend target typecheck it through a root `tsconfig.web.json`. Include `generated` in the Node project, exclude routed `(frontend)` files from it, and include those files plus `generated/web.ts` in the browser project. Packages with a native target also own a `tsconfig.native.json` with no DOM lib that includes `src/extensions/**/(frontend)/**/*.native.*` and `generated/native.ts`; exclude `**/*.native.*` from `tsconfig.web.json` and add `@babel/core`, `react-native`, and `react-native-unistyles` to the package's dev dependencies. `layers/agent/po-task` is the working example.

## Host builds

`@agimon-ai/po-build/rolldown` composes a host entrypoint's platform at build time. An entrypoint imports
`virtual:po-host-entry` for `HostPlatformLive` and `makeHostRuntime`:

- `target: 'node'` builds on `createNodePlatformBaseLayer` from `@agimon-ai/po-host-node` (or `platformModule`).
- `target: 'cloudflare'` needs `platformModule` exporting `CloudflarePlatformLive`, and makes one runtime per
  Durable Object activation.
- `overrides` maps a service name to a module exporting a `Live` layer. Overrides read and replace base services;
  `transport` (default true) adds `PoTransportLive` once; a `Protocol` override replaces it. With `transport: false`
  no Protocol service exists, so a Protocol override is refused.
- Generated imports resolve from a real file of the consuming package (`resolutionAnchor`, or the importer).

Run `po-build --config po-host.config.ts [--target node|cloudflare] [--platform <module>] [--override Name=module]`.
The config's default export comes from `defineHostConfig`. `diDriverGatePlugin()` fails any build where a
non-host module imports `@agimon-ai/po-host-*`; only host and CLI packages, `src/bin`, `src/testing` and `tests`
may. The extension preset installs it.
