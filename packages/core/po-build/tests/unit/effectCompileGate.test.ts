import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, describe, expect, it } from 'vitest';

import { generateExtension } from '../../src/services/generate';
import { renderServerEntry } from '../../src/services/renderEntry';

const execute = promisify(execFile);
const PO_CORE = path.resolve(import.meta.dirname, '../../../po-core');
const PO_CONTRACT = path.resolve(import.meta.dirname, '../../../po-contract');
const TSC = path.resolve(import.meta.dirname, '../../node_modules/.bin/tsc');

const CONTRACTS = `import { defineLazyServiceContract, defineReadinessContract, defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const PoFs = defineServiceContract<{ read(file: string): string }>()('test/fs', { scope: 'host', description: 'Reads files.' });
export const SessionClock = defineServiceContract<{ now(): number }>()('test/session-clock', { scope: 'session', description: 'Tells session time.' });
export const Unlisted = defineServiceContract<{ ping(): void }>()('test/unlisted', { scope: 'host', description: 'Never injected.' });
export const Catalog = defineServiceContract<{ list(): readonly string[] }>()('test/catalog', { scope: 'workspace', description: 'Lists entries.' });
export const Orphan = defineServiceContract<{ list(): readonly string[] }>()('test/orphan', { scope: 'workspace', description: 'Nobody implements this.' });
export const LazyStore = defineLazyServiceContract<{ describe(): string }, { run(): string }>()('test/lazy-store', {
  scope: 'workspace',
  description: 'Separates cold metadata from lazy execution.',
});
export const ReadyCatalog = defineReadinessContract('test/ready-catalog', {
  scope: 'workspace',
  description: 'Requires catalog readiness.',
  prerequisites: [{ contract: Catalog }],
});
export const ReadyUnlisted = defineReadinessContract('test/ready-unlisted', {
  scope: 'workspace',
  description: 'Requires an unlisted contract.',
  prerequisites: [{ contract: Unlisted }],
});
`;

const ROOT = 'src/extensions/workspaces/(backend)/root.server.ts';
const CONTRACT = 'src/extensions/workspaces/(backend)/contract/catalog.server.ts';
const COMMAND = 'src/extensions/workspaces/sessions/(backend)/command/search.server.ts';

/** A workspace root that injects a host contract and implements the level's contract. */
const rootSource = (inject: string, build: string, catalog = "Effect.succeed({ list: () => ['a'] })"): string =>
  `import { Effect } from 'effect';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, PoFs, SessionClock } from '../../../contracts';

void PoFs;
void SessionClock;
export default defineRoot(${build}, {
  id: 'test/workspace-root',
  inject: [${inject}],
  services: [defineService(Catalog, ${catalog})],
});
`;

const commandSource = (body: string): string => `import { Effect } from 'effect';
import { defineServerCommand, PolicyDeniedError } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, Unlisted } from '../../../../../contracts';
import root from '../../../(backend)/root.server';

void Catalog;
void Unlisted;
void PolicyDeniedError;
void root;
export default defineServerCommand(${body});
`;

const VALID: Record<string, string> = {
  'src/contracts.ts': CONTRACTS,
  [ROOT]: rootSource('PoFs', "Effect.gen(function* () { const fs = yield* PoFs; return { prefix: fs.read('x') }; })"),
  [CONTRACT]: "import { Catalog } from '../../../../contracts';\n\nexport default Catalog;\n",
  [COMMAND]: commandSource(
    `Effect.gen(function* () {
  const catalog = yield* Catalog;
  const { prefix } = yield* root.tag;
  return { description: prefix + catalog.list().join(','), execute: () => undefined };
})`,
  ),
};

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-effect-gate-'));
  created.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@acme/po-gate', type: 'module' }));
  for (const [relative, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
    fs.writeFileSync(path.join(dir, relative), source);
  }
  // The same realpath as po-core's copy, so both sides see one `effect`.
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(fs.realpathSync(path.join(PO_CORE, 'node_modules/effect')), path.join(dir, 'node_modules/effect'));
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noUnusedLocals: true,
        skipLibCheck: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        types: [],
        paths: {
          '@agimon-ai/po-contract/serverContract': [path.join(PO_CONTRACT, 'src/exports/serverContract.ts')],
          '@agimon-ai/po-core/pluginAbi': [path.join(PO_CORE, 'src/exports/pluginAbi.ts')],
          '@agimon-ai/po-core/serverPlugin': [path.join(PO_CORE, 'src/exports/serverPlugin.ts')],
        },
      },
      include: ['src', 'generated'],
    }),
  );
  generateExtension({ packageDir: dir, target: 'server' });
  return dir;
}

/** Type errors in the package's own files; po-core's own diagnostics are not this gate's subject. */
async function typeErrors(dir: string): Promise<string> {
  try {
    await execute(TSC, ['-p', 'tsconfig.json', '--pretty', 'false'], { cwd: dir, maxBuffer: 8 * 1024 * 1024 });
    return '';
  } catch (error) {
    const output = (error as { stdout?: string }).stdout ?? String(error);
    return output
      .split('\n')
      .filter((line) => line.startsWith('src/') || line.startsWith('generated/') || line.startsWith(' '))
      .join('\n');
  }
}

describe('Effect server entry compile gate', () => {
  it('emits a gated entry that typechecks when every read is declared', async () => {
    const dir = fixture(VALID);
    const entry = fs.readFileSync(path.join(dir, 'generated/server.ts'), 'utf8');
    expect(entry).toContain("from '@agimon-ai/po-core/pluginAbi'");
    expect(entry).toContain("gateRoot<never, 'workspace'>()(rootWorkspace)");
    expect(entry).toContain("withIdentity({ name: 'search' }, asContribution(commandSearch))");
    expect(entry).toContain("gateProvides<PoRootGrants<typeof rootWorkspace, 'workspace'>>()(contractCatalog)");
    expect(await typeErrors(dir)).toBe('');
  }, 60_000);

  it('allows a session root and its routed command to read a workspace service directly', async () => {
    expect(
      await typeErrors(
        fixture({
          ...VALID,
          'src/extensions/workspaces/sessions/(backend)/root.server.ts': `import { Effect } from 'effect';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Catalog } from '../../../../contracts';
export default defineRoot(Effect.gen(function* () { return (yield* Catalog).list(); }), {
  id: 'test/session-root', inject: [], services: [],
});`,
        }),
      ),
    ).toBe('');
  }, 60_000);

  it('defers widened workspace IDs to the built entry', async () => {
    expect(
      await typeErrors(
        fixture({
          ...VALID,
          'src/contracts.ts': CONTRACTS.replace("'test/catalog'", "'test/catalog' as string"),
          'src/extensions/workspaces/sessions/(backend)/contract/clock.server.ts':
            "import { SessionClock } from '../../../../../contracts'; export default SessionClock;",
          'src/extensions/workspaces/sessions/(backend)/root.server.ts': `import { Effect } from 'effect';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { SessionClock } from '../../../../contracts';
export default defineRoot(Effect.void, {
  id: 'test/session-root', inject: [], services: [defineService(SessionClock, Effect.succeed({ now: () => 1 }))],
});`,
        }),
      ),
    ).toBe('');
  }, 60_000);

  it.each([
    [
      'a session contract alias shadowing the workspace contract',
      {
        'src/extensions/workspaces/sessions/(backend)/contract/alias.server.ts':
          "import { Catalog } from '../../../../../contracts'; export default Catalog;",
      },
      'does not satisfy the constraint',
    ],
    [
      'a missing edge export',
      {
        'src/services/demo/index.ts': 'export const original = true;',
        'src/services/demo/index.edge.ts': 'export {};',
      },
      'original',
    ],
    [
      'an extra edge export',
      {
        'src/services/demo/index.ts': 'export {};',
        'src/services/demo/index.edge.ts': 'export const unexpected = true;',
      },
      'unexpected',
    ],
    [
      'an unused session injection on a workspace root',
      { [ROOT]: rootSource('PoFs, SessionClock', "Effect.succeed({ prefix: 'x' })") },
      '_poRootInjectsDeeperScope',
    ],
    [
      'an undeclared inject',
      {
        [COMMAND]: commandSource(
          "Effect.gen(function* () { yield* Unlisted; return { description: 'x', execute: () => undefined }; })",
        ),
      },
      '_poReadsUndeclared',
    ],
    [
      'a session contract injected into a workspace root',
      {
        [ROOT]: rootSource(
          'PoFs, SessionClock',
          'Effect.gen(function* () { const clock = yield* SessionClock; return { prefix: String(clock.now()) }; })',
        ),
      },
      '_poRootReadsUndeclared',
    ],
    [
      'an unhandled PolicyDeniedError',
      {
        [COMMAND]: commandSource(
          "Effect.fail(new PolicyDeniedError({ serviceId: 'test/fs', pluginId: 'gate', reason: 'denied' })).pipe(Effect.as({ description: 'x', execute: () => undefined }))",
        ),
      },
      '_poUnhandledError',
    ],
    [
      'contract shape drift',
      {
        [ROOT]: rootSource(
          'PoFs',
          "Effect.gen(function* () { const fs = yield* PoFs; return { prefix: fs.read('x') }; })",
          'Effect.succeed({ list: () => 42 })',
        ),
      },
      'src/extensions/workspaces/(backend)/root.server.ts',
    ],
    [
      'a contract no root implements',
      { [CONTRACT]: "import { Orphan } from '../../../../contracts';\n\nexport default Orphan;\n" },
      '_poContractHasNoImplementation',
    ],
  ])(
    'rejects %s',
    async (_name, overrides, expected) => {
      expect(await typeErrors(fixture({ ...VALID, ...overrides }))).toContain(expected);
    },
    60_000,
  );

  it('accepts valid lazy service, readiness contract, and activity readiness declarations', async () => {
    const dir = fixture({
      ...VALID,
      [ROOT]: `import { Effect } from 'effect';
import { defineActivity, defineLazyService, defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, LazyStore, PoFs, ReadyCatalog } from '../../../contracts';

const activity = defineActivity(
  Effect.succeed({ name: 'sync', start: () => () => undefined }),
  { readiness: [ReadyCatalog] },
);

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [
      defineService(Catalog, Effect.succeed({ list: () => ['a'] })),
      defineLazyService(LazyStore, {
        loader: Effect.succeed({ describe: () => 'cold' }),
        execution: Effect.succeed({ run: () => 'warm' }),
      }),
    ],
    readiness: [ReadyCatalog],
    activities: [activity],
  },
);
`,
    });
    expect(await typeErrors(dir)).toBe('');
  }, 60_000);

  it.each([
    [
      'a root declaring an undeclared readiness prerequisite',
      {
        [ROOT]: `import { Effect } from 'effect';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, PoFs, ReadyUnlisted } from '../../../contracts';

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [defineService(Catalog, Effect.succeed({ list: () => ['a'] }))],
    readiness: [ReadyUnlisted],
  },
);
`,
      },
      '_poReadinessUndeclared',
    ],
    [
      'a lazy service with mismatched loader or execution contract shape',
      {
        [ROOT]: `import { Effect } from 'effect';
import { defineLazyService, defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, LazyStore, PoFs } from '../../../contracts';

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [
      defineService(Catalog, Effect.succeed({ list: () => ['a'] })),
      defineLazyService(LazyStore, {
        loader: Effect.succeed({ describe: () => 123 }),
        execution: Effect.succeed({ run: () => 'warm' }),
      }),
    ],
  },
);
`,
      },
      'src/extensions/workspaces/(backend)/root.server.ts',
    ],
    [
      'an activity missing its required readiness grant',
      {
        [COMMAND]: `import { Effect } from 'effect';
import { defineActivity } from '@agimon-ai/po-core/pluginAbi';
import { ReadyUnlisted } from '../../../../../contracts';

export default defineActivity(
  Effect.succeed({ name: 'sync', start: () => () => undefined }),
  { readiness: [ReadyUnlisted] },
);
`,
      },
      '_poActivityMissingReadinessGrant',
    ],
  ])(
    'rejects %s',
    async (_name, overrides, expected) => {
      expect(await typeErrors(fixture({ ...VALID, ...overrides }))).toContain(expected);
    },
    60_000,
  );

  it('accepts a valid loader-only surface using gateLoaderAt with non-lazy grants', async () => {
    const dir = fixture({
      ...VALID,
      [ROOT]: `import { Effect } from 'effect';
import { defineLazyService, defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, LazyStore, PoFs } from '../../../contracts';

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [
      defineService(Catalog, Effect.succeed({ list: () => ['a'] })),
      defineLazyService(LazyStore, {
        loader: Effect.succeed({ describe: () => 'cold' }),
        execution: Effect.succeed({ run: () => 'warm' }),
      }),
    ],
  },
);
`,
      'src/loaderGateCheck.ts': `import { Effect } from 'effect';
import {
  asContribution,
  defineServerCommand,
  gateLoaderAt,
  type PoRootGrants,
} from '@agimon-ai/po-core/pluginAbi';
import { Catalog } from './contracts';
import type root from './extensions/workspaces/(backend)/root.server';

const loaderSurface = defineServerCommand(
  Effect.gen(function* () {
    const catalog = yield* Catalog;
    return { description: catalog.list().join(','), execute: () => undefined };
  }),
);

export const gated = gateLoaderAt<PoRootGrants<typeof root, 'workspace'>>()(asContribution(loaderSurface));
`,
    });
    expect(await typeErrors(dir)).toBe('');
  }, 60_000);

  it.each([
    [
      'a root activity missing its required readiness grant',
      {
        [ROOT]: `import { Effect } from 'effect';
import { defineActivity, defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, PoFs, ReadyUnlisted } from '../../../contracts';

const activity = defineActivity(
  Effect.succeed({ name: 'sync', start: () => () => undefined }),
  { readiness: [ReadyUnlisted] },
);

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [defineService(Catalog, Effect.succeed({ list: () => ['a'] }))],
    activities: [activity],
  },
);
`,
      },
      '_poActivityMissingReadinessGrant',
    ],
    [
      'a loader-only surface requiring a provided lazy service via 1-arg gateLoaderAt',
      {
        [ROOT]: `import { Effect } from 'effect';
import { defineLazyService, defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, LazyStore, PoFs } from '../../../contracts';

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs],
    services: [
      defineService(Catalog, Effect.succeed({ list: () => ['a'] })),
      defineLazyService(LazyStore, {
        loader: Effect.succeed({ describe: () => 'cold' }),
        execution: Effect.succeed({ run: () => 'warm' }),
      }),
    ],
  },
);
`,
        'src/loaderGateCheck.ts': `import { Effect } from 'effect';
import {
  asContribution,
  defineServerCommand,
  gateLoaderAt,
  type PoRootGrants,
} from '@agimon-ai/po-core/pluginAbi';
import { LazyStore } from './contracts';
import type root from './extensions/workspaces/(backend)/root.server';

const loaderSurface = defineServerCommand(
  Effect.gen(function* () {
    const store = yield* LazyStore;
    return { description: store.loader.describe(), execute: () => undefined };
  }),
);

export const gated = gateLoaderAt<PoRootGrants<typeof root, 'workspace'>>()(asContribution(loaderSurface));
`,
      },
      '_poLoaderCannotRequireExecution',
    ],
    [
      'a loader-only surface requiring an injected lazy service via 1-arg gateLoaderAt',
      {
        [ROOT]: `import { Effect } from 'effect';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Catalog, LazyStore, PoFs } from '../../../contracts';

export default defineRoot(
  Effect.gen(function* () {
    const fs = yield* PoFs;
    return { prefix: fs.read('x') };
  }),
  {
    id: 'test/workspace-root',
    inject: [PoFs, LazyStore],
    services: [defineService(Catalog, Effect.succeed({ list: () => ['a'] }))],
  },
);
`,
        'src/loaderGateCheck.ts': `import { Effect } from 'effect';
import {
  asContribution,
  defineServerCommand,
  gateLoaderAt,
  type PoRootGrants,
} from '@agimon-ai/po-core/pluginAbi';
import { LazyStore } from './contracts';
import type root from './extensions/workspaces/(backend)/root.server';

const loaderSurface = defineServerCommand(
  Effect.gen(function* () {
    const store = yield* LazyStore;
    return { description: store.loader.describe(), execute: () => undefined };
  }),
);

export const gated = gateLoaderAt<PoRootGrants<typeof root, 'workspace'>>()(asContribution(loaderSurface));
`,
      },
      '_poLoaderCannotRequireExecution',
    ],
  ])(
    'mechanically rejects %s',
    async (_name, overrides, expected) => {
      expect(await typeErrors(fixture({ ...VALID, ...overrides }))).toContain(expected);
    },
    60_000,
  );

  it('emits gateLoaderAt only for loader field bindings in renderServerEntry', () => {
    const entryDir = '/tmp/po-render-entry-test/generated';
    const rendered = renderServerEntry(
      {
        target: 'server',
        notices: [],
        roots: [
          {
            file: 'src/extensions/workspaces/(backend)/root.server.ts',
            side: 'backend',
            scope: 'workspace',
            gates: [],
            surface: undefined,
            route: [],
            name: 'root',
            target: undefined,
            platform: 'server',
            role: 'root',
          },
        ],
        contracts: [],
        escapeHatches: [],
        models: [],
        contributions: [
          {
            field: 'loaders',
            entry: {
              file: 'src/extensions/workspaces/(backend)/loader/catalog.server.ts',
              side: 'backend',
              scope: 'workspace',
              gates: [],
              surface: 'loader',
              route: [],
              name: 'catalog',
              target: undefined,
              platform: 'server',
              role: 'contribution',
            },
          },
          {
            field: 'commands',
            entry: {
              file: 'src/extensions/workspaces/(backend)/command/run.server.ts',
              side: 'backend',
              scope: 'workspace',
              gates: [],
              surface: 'command',
              route: [],
              name: 'run',
              target: undefined,
              platform: 'server',
              role: 'contribution',
            },
          },
        ],
      },
      { packageName: '@acme/po-loader-gate', pluginId: 'po-loader-gate', root: '/tmp/po-render-entry-test', entryDir },
    );
    expect(rendered).toContain("gateLoaderAt<PoRootGrants<typeof rootWorkspace, 'workspace'>>()");
    expect(rendered).toContain("gateAt<PoRootGrants<typeof rootWorkspace, 'workspace'>>()");
    expect(rendered).toMatch(/import \{[^}]*gateLoaderAt[^}]*\} from '@agimon-ai\/po-core\/pluginAbi'/);
    expect(rendered).toMatch(/import \{[^}]*gateAt[^}]*\} from '@agimon-ai\/po-core\/pluginAbi'/);
  });
});
