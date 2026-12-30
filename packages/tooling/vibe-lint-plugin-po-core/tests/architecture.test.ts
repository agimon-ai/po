import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vitest';

import { architecture, coreDiBoundary, durableFeatures, noPiTelemetry } from '../src/index';

function checkDurable(relative: string, text: string): string | null {
  const root = mkdtempSync(join(tmpdir(), 'po-core-durable-'));
  try {
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return durableFeatures.check!(file, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const DOC =
  "import { defineDoc } from '@agimon-ai/po-agent';\nexport const D = defineDoc({ kind: 'po.queue.held', version: 1 });";

test('places each po-agent definition in its durable feature file', () => {
  expect(checkDurable('src/services/durableQueue/docs.ts', DOC)).toBeNull();
  expect(checkDurable('src/services/queue/docs.ts', DOC)).toContain(
    'defineDoc belongs in src/services/durable<Feature>/docs.ts',
  );
  expect(checkDurable('src/services/durableQueue/index.ts', DOC)).toContain('docs.ts');
  const aliasedHook = "import { hook as h } from '@agimon-ai/po-agent';\nh(Task, {});";
  expect(checkDurable('src/services/durableQueue/extension.ts', aliasedHook)).toBeNull();
  expect(checkDurable('src/server/directHarnessRuntimeInstall.ts', aliasedHook)).toBeNull();
  expect(checkDurable('src/server/other.ts', aliasedHook)).toContain('hook belongs in');
  // Po's own MCP defineTool is not a po-agent definition.
  expect(
    checkDurable('src/services/tools/index.ts', "import { defineTool } from '../mcp';\ndefineTool({});"),
  ).toBeNull();
});

function checkLayer(relative: string, text: string): string | null {
  const parent = mkdtempSync(join(tmpdir(), 'po-core-layer-'));
  const root = join(parent, 'layers', 'agent', 'po-task');
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-task' }));
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return durableFeatures.check!(file, root);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

test('lets layers/* packages define their own <pkg>.* documents with definePluginDoc', () => {
  const pluginDoc = (kind: string, helper = 'definePluginDoc') =>
    `import { ${helper} } from '@agimon-ai/po-agent';\nexport const D = ${helper}({ owner: '@agimon-ai/po-task', kind: '${kind}', version: 1 });`;
  expect(checkLayer('src/services/board/docs.ts', pluginDoc('po-task.board'))).toBeNull();
  expect(
    checkLayer('src/services/board/index.ts', pluginDoc('po-task.card.state', 'definePluginDocFamily')),
  ).toBeNull();
  for (const bad of ['po.queue', 'po-team.board', 'po-task', 'po-task.Board'])
    expect(checkLayer('src/services/board/docs.ts', pluginDoc(bad))).toContain(`Kind "${bad}" must be po-task.`);
  // Plain defineDoc keeps the core rules, also in a layer.
  expect(checkLayer('src/services/board/docs.ts', DOC)).toContain('belongs in src/services/durable<Feature>/docs.ts');
  // Outside layers/, definePluginDoc follows the core rules.
  expect(checkDurable('src/services/durableQueue/docs.ts', pluginDoc('po-task.board'))).toContain(
    'Kind "po-task.board" must be po.',
  );
});

test('requires po.* kind names', () => {
  const kind = (value: string) => DOC.replace('po.queue.held', value);
  expect(checkDurable('src/services/durableQueue/docs.ts', kind('po.fast-mode'))).toBeNull();
  for (const bad of ['pi.inbox', 'po.Queue', 'queue', 'po.queue_held'])
    expect(checkDurable('src/services/durableQueue/docs.ts', kind(bad))).toContain(`Kind "${bad}"`);
  const entry = "import { defineEntry } from '@agimon-ai/po-agent';\nexport const E = defineEntry('po-message');";
  expect(checkDurable('src/services/durableQueue/entries.ts', entry)).toContain('Kind "po-message"');
});

test('places po-agent definitions and checks their kinds', () => {
  const entry = "import { defineEntry } from '@agimon-ai/po-agent';\nexport const E = defineEntry('pi.user');";
  expect(checkDurable('src/services/durableQueue/entries.ts', entry)).toContain('Kind "pi.user"');
});
test('rejects opaque root folders and retired package imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-core-rules-'));
  try {
    mkdirSync(join(root, 'src/adapters'), { recursive: true });
    const file = join(root, 'src/adapters/example.ts');
    writeFileSync(file, "import { value } from '@agimon-ai/po-kernel';");
    const result = architecture.check!(file, root);
    expect(result).toContain('Unsupported source folder');
    expect(result).toContain('Removed package');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('permits src/bin only in @agimon-ai/po-sparo', () => {
  const parent = mkdtempSync(join(tmpdir(), 'po-core-bin-'));
  const checkBin = (subpath: string, name: string, relative = 'src/bin/cli.ts'): string | null => {
    const root = join(parent, subpath);
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name }));
    writeFileSync(file, 'export {};');
    return architecture.check!(file, root);
  };
  try {
    expect(checkBin('packages/utils/po-sparo', '@agimon-ai/po-sparo')).toBeNull();
    expect(checkBin('packages/utils/po-sparo', '@agimon-ai/po-sparo', 'src/bin/nodeAdapters.ts')).toBeNull();
    expect(checkBin('packages/utils/po-sparo', '@agimon-ai/po-sparo', 'src/other/file.ts')).toContain(
      'Unsupported source folder',
    );
    expect(checkBin('packages/utils/po-sparo', '@agimon-ai/other')).toContain('Unsupported source folder');
    expect(checkBin('packages/core/po-core', '@agimon-ai/po-core')).toContain('Unsupported source folder');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('allows portable po-agent imports everywhere and host bindings only behind IoC', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-core-imports-'));
  const check = (relative: string, text: string): string | null => {
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return architecture.check!(file, root);
  };
  try {
    expect(check('src/exports/index.ts', "export * from '@agimon-ai/po-mesh/federation';")).toBeNull();
    expect(
      check('src/schemas/identity.ts', "import type { FederationGrant } from '@agimon-ai/po-mesh/federation';"),
    ).toBeNull();
    for (const specifier of ['@agimon-ai/po-mesh', '@agimon-ai/po-mesh/rosterPeerLink']) {
      expect(check('src/exports/index.ts', `export * from '${specifier}';`)).toContain('is not allowed here');
    }
    expect(check('src/server/x.ts', "import '@agimon-ai/po-mesh/federation';")).toContain('is not allowed here');
    const env = "import { type FileSystem } from '@agimon-ai/po-agent/env';";
    expect(check('src/server/sessionFilesApi.ts', env)).toBeNull();
    // po-auth-server style type-only import of the SQLite contract passes anywhere.
    expect(
      check('src/schemas/platform.ts', "import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';"),
    ).toBeNull();
    // Node host bindings live in po-host-node, which po-core never imports: entrypoints inject them.
    for (const file of [
      'src/server/x.ts',
      'src/services/nodePlatform/index.ts',
      'src/services/durableRequestReceipts/index.ts',
    ])
      expect(check(file, "import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';")).toContain(
        'Downstream dependency: @agimon-ai/po-host-node',
      );
    // The upstream runtime po-agent replaced is refused everywhere, value or type import.
    const removed = ['@earendil-works', 'pi-durable'].join('/');
    expect(check('src/server/x.ts', `import type { Storage } from '${removed}';`)).toContain('Removed package');
    expect(check('src/server/x.ts', `import { x } from '${removed}/env';`)).toContain('Removed package');
    expect(check('src/server/x.ts', "import { createSession } from '@agimon-ai/po-agent';")).toBeNull();
    expect(
      check('src/server/x.ts', "import { createStorageConformance } from '@agimon-ai/po-agent/testing';"),
    ).toContain('is not allowed here');
    expect(
      check(
        'src/services/identityHome/index.ts',
        "import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';",
      ),
    ).toBeNull();
    expect(
      check(
        'src/services/x/index.ts',
        "import { openDurableObjectSqliteStorage } from '@agimon-ai/po-persist/sqliteCloudflare';",
      ),
    ).toContain('is not allowed here');
    expect(
      check(
        'src/exports/history.ts',
        "export { localWorkspaceRecords } from '@agimon-ai/po-persist/workspaceRecords';",
      ),
    ).toBeNull();
    expect(
      check(
        'src/services/x/index.ts',
        "import { localWorkspaceRecords } from '@agimon-ai/po-persist/workspaceRecords';",
      ),
    ).toContain('is not allowed here');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('allows the standalone sink below core and rejects the retired telemetry package', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-core-telemetry-imports-'));
  try {
    const manifest = join(root, 'package.json');
    writeFileSync(manifest, JSON.stringify({ dependencies: { '@agimon-ai/po-logsink': 'workspace:*' } }));
    expect(architecture.check!(manifest, root)).toBeNull();
    for (const leaf of ['po-agent', 'po-persist', 'po-provider', 'po-transport']) {
      writeFileSync(manifest, JSON.stringify({ dependencies: { [`@agimon-ai/${leaf}`]: 'workspace:*' } }));
      expect(architecture.check!(manifest, root)).toBeNull();
    }
    writeFileSync(manifest, JSON.stringify({ dependencies: { '@agimon-ai/po-telemetry': 'workspace:*' } }));
    expect(architecture.check!(manifest, root)).toContain('Downstream dependency: @agimon-ai/po-telemetry');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects direct Pi telemetry references and manifest declarations', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-core-telemetry-'));
  const manifestPath = 'packages/core/po-agent/package.json';
  const name = '@earendil-works/pi-telemetry';
  const check = (relative: string, text: string, configRoot = root) => {
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return noPiTelemetry.check!(file, configRoot);
  };
  try {
    for (const text of [
      `import type { SpanAttributes } from '${name}';`,
      `export * from '${name}/node';`,
      `void import(\`${name}\`);`,
      `const telemetry = require('${name}');`,
      `type Telemetry = import('${name}').TelemetryContext;`,
    ])
      expect(check('packages/core/po-agent/src/services/session/index.ts', text)).toContain(
        'Direct Pi telemetry reference',
      );
    expect(check('src/note.ts', `const text = '${name}';`)).toBeNull();
    const manifest = (section: string) => JSON.stringify({ [section]: { [name]: '1.8.0' } });
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
      expect(check(manifestPath, manifest(section))).toContain(`in ${section}`);
    expect(check('packages/new/package.json', manifest('dependencies'))).toContain('Direct Pi telemetry dependency');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('admits po-di without allowing other downstream dependencies', () => {
  const root = mkdtempSync(join(tmpdir(), 'po-core-deps-'));
  try {
    const file = join(root, 'package.json');
    writeFileSync(
      file,
      JSON.stringify({ dependencies: { '@agimon-ai/po-di': 'workspace:*', '@agimon-ai/po-cli': 'workspace:*' } }),
    );
    expect(architecture.check!(file, root)).toBe('Downstream dependency: @agimon-ai/po-cli');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function checkDi(pkg: string, text: string, relative = 'src/services/example.ts') {
  const parent = mkdtempSync(join(tmpdir(), 'po-di-rule-'));
  try {
    const root = join(parent, pkg);
    const file = join(root, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return coreDiBoundary.check!(file, root);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

test('keeps the DI leaf independent of Node and po-core', () => {
  for (const code of [
    "import type { T } from '@agimon-ai/po-core';",
    "export * from '@agimon-ai/po-core/server';",
    "import('../../../po-core/src/example');",
    "require('fs');",
    "import fs = require('node:fs');",
    "type T = import('node:path').T;",
  ])
    expect(checkDi('po-di', code)).toContain('cannot import');
  expect(checkDi('po-di', "import { Effect } from 'effect'; // require('node:fs')")).toBeNull();
  expect(checkDi('po-agent', "import 'node:fs';")).toBeNull();
});

test('rejects duplicate engine declarations but allows adapters and the original migration sites', () => {
  for (const code of [
    'class DiScopeBindings {}',
    'function makeGenerationGate() {}',
    'const createDiGraphPlanner = () => {};',
    'class PoProbationTracker {}',
    'class DiPublicationOwner {}',
    'function makeReadinessRegistry() {}',
    'const createTransactionCoordinator = () => {};',
    'class PoLayerEngine {}',
    'function createLeaseEngine() {}',
  ])
    expect(checkDi('po-core', code)).toContain('Duplicate DI engine');
  expect(checkDi('po-core', 'function makeGenerationGate() {}', 'src/server/generationGate.ts')).toBeNull();
  expect(checkDi('po-core', "export { DiScopeBindings, DiPublicationOwner } from '@agimon-ai/po-di';")).toBeNull();
});

test('rejects unstable Effect primitives in po-di and po-core while allowing stable primitives', () => {
  for (const code of [
    "import { LayerMap } from 'effect';",
    "import { LayerRef } from 'effect/LayerRef';",
    "import { PartitionedSemaphore } from 'effect';",
    "import { PartitionedSemaphore } from 'effect/unstable/PartitionedSemaphore';",
  ])
    expect(checkDi('po-di', code)).toContain('Unstable Effect primitive');
  for (const code of ["import { LayerMap } from 'effect';", "import { LayerRef } from 'effect/LayerRef';"])
    expect(checkDi('po-core', code)).toContain('Unstable Effect primitive');
  expect(
    checkDi('po-di', "import { Effect, TxRef, TxHashMap, Semaphore, RcRef, RcMap, Layer } from 'effect';"),
  ).toBeNull();
  expect(checkDi('po-core', "import { PartitionedSemaphore } from 'effect';")).toBeNull();
});
