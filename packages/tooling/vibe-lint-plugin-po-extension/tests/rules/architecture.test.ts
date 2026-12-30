import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { RuleOptions } from '@agimon-ai/po-lint';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dataTypePlacement,
  DEFAULT_FIXED_CORE_PACKAGES,
  poServerPluginShape,
  poCleanArchitectureBoundary,
  poFolderLayout,
  poLayerBoundary,
  flatServiceLayout,
  noAmbientHostAccess,
  noForwardingModule,
  noInternalPublicImport,
  noSyncConfigShims,
  packageLayerOrder,
  portsDeclaredInTypes,
  publicExportBoundary,
  schemaPlacement,
  serviceBoundary,
} from '../../src/rules/architecture.js';
import { poPackageShape, thinPiAdapter } from '../../src/rules/conventions.js';
import { piExtensionDefaultFactory } from '../../src/rules/piExtensionContract.js';

function boundaryContext(options: RuleOptions = {}) {
  return { boundary: null, options };
}

describe('Po deterministic architecture rules', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-architecture-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects retired Pi metadata when its only routes name the retired terminal platform', () => {
    const manifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-demo',
        pi: { extensions: ['./dist/extensions/pi.mjs'] },
      }),
    );
    write('src/extensions/(backend)/tool/hello.cli.ts', 'export default {};');
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain('Pi entries are retired');
    expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  it('accepts canonical roots and rejects implementation in legacy roots', () => {
    const service = write('src/services/runs/runService.ts', 'export const run = true;');
    const entry = write('src/exports/index.ts', "export { run } from '../services/runs/runService.ts';");
    const prompt = write('src/prompts/po-use-example/SKILL.md', '# Example\n');
    const legacy = write('src/runs/runService.ts', 'export const run = true;');

    expect(poFolderLayout.check?.(service, root, boundaryContext())).toBeNull();
    expect(poFolderLayout.check?.(entry, root, boundaryContext())).toBeNull();
    expect(poFolderLayout.check?.(prompt, root, boundaryContext())).toBeNull();
    expect(poFolderLayout.check?.(legacy, root, boundaryContext())).toContain('is forbidden');
  });

  it('rejects obsolete roots even when their names previously represented composition', () => {
    for (const folder of ['adapters', 'commands', 'container', 'containers', 'providers']) {
      const file = write(`src/${folder}/entry.ts`, 'export function entry() {}');
      expect(poFolderLayout.check?.(file, root, boundaryContext())).toContain('Legacy root');
    }
    const deleted = path.join(root, 'src/adapters/deleted.ts');
    expect(poFolderLayout.check?.(deleted, root, boundaryContext())).toBeNull();
  });

  it('treats prompts as a resource root in the package source vocabulary', () => {
    const manifest = write('package.json', JSON.stringify({ name: '@scope/package' }));
    write('src/prompts/po-use-example/SKILL.md', '# Example\n');

    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toBeNull();
  });

  it('permits pure public facades only under src/exports', () => {
    const publicFacade = write('src/exports/index.ts', "export { run } from '../services/runService.ts';");
    const serviceFacade = write('src/services/index.ts', "export { run } from './runService.ts';");
    const privateFacade = write('src/bin/workerEntry.ts', "export * from './worker.ts';");

    expect(publicExportBoundary.check?.(publicFacade, root, boundaryContext())).toBeNull();
    expect(publicExportBoundary.check?.(serviceFacade, root, boundaryContext())).toContain('src/exports');
    expect(publicExportBoundary.check?.(privateFacade, root, boundaryContext())).toContain('src/exports');
  });

  it('does not classify local exports or executable runtime entries as pure re-exports', () => {
    const localExport = write('src/services/local.ts', 'const value = true; export { value };');
    const runtimeEntry = write(
      'src/bin/worker.ts',
      "import { parentPort } from 'node:worker_threads'; parentPort?.postMessage('ready');",
    );

    expect(publicExportBoundary.check?.(localExport, root, boundaryContext())).toBeNull();
    expect(publicExportBoundary.check?.(runtimeEntry, root, boundaryContext())).toBeNull();
  });

  it('keeps generated migration history outside src', () => {
    expect(poFolderLayout.check?.(write('src/db/migrations.lock.json', '{}'), root, boundaryContext())).toContain('db');
    expect(poFolderLayout.check?.(write('drizzle/migrations.lock.json', '{}'), root, boundaryContext())).toBeNull();
  });

  it('blocks relative, dynamic, and package-self imports through public facades', () => {
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-example' }));
    const service = write(
      'src/services/runService.ts',
      [
        "import { publicValue } from '../exports/index.ts';",
        "const later = import('../exports/runtime.ts');",
        "import type { PublicType } from '@agimon-ai/po-example/types';",
        'export { later, publicValue };',
      ].join('\n'),
    );

    expect(noInternalPublicImport.check?.(service, root, boundaryContext())).toContain('../exports/index.ts');
    expect(noInternalPublicImport.check?.(service, root, boundaryContext())).toContain('@agimon-ai/po-example/types');
  });

  it('enforces the canonical inward layer direction', () => {
    const model = write('src/models/run.ts', "import { run } from '../services/run';");
    const adapter = write('src/extensions/pi.ts', "import { run } from '../services/run';");

    expect(poLayerBoundary.check?.(model, root, boundaryContext())).toContain('forbidden dependencies');
    expect(poLayerBoundary.check?.(adapter, root, boundaryContext())).toBeNull();
  });

  // src/web is retired. Browser code colocates with the routed file that renders
  // it, so web is no longer a canonical root and the folder rule reports it.
  it('rejects src/web as a canonical root', () => {
    write('package.json', JSON.stringify({ name: '@scope/package' }));
    const panel = write('src/web/DemoPanel.tsx', "import type { D } from '../types/webDemo.ts';");

    const report = poFolderLayout.check?.(panel, root, boundaryContext());
    expect(report).toContain('Unknown root "web"');
    expect(report).toContain('(frontend)/_components');
  });
  it('accepts composed canonical roots and rejects legacy controller and tool roots', () => {
    write('package.json', JSON.stringify({ name: '@scope/package' }));
    const model = write('src/models/session.ts', 'export const session = {};');
    const service = write(
      'src/services/session/index.ts',
      "import { createHash } from 'node:crypto'; export const digest = () => createHash('sha256');",
    );
    const tui = write(
      'src/tui/session.ts',
      "import { session } from '../models/session'; export const render = () => session;",
    );
    for (const file of [model, service]) {
      expect(poFolderLayout.check?.(file, root, boundaryContext())).toBeNull();
      expect(poLayerBoundary.check?.(file, root, boundaryContext())).toBeNull();
    }
    expect(poFolderLayout.check?.(tui, root, boundaryContext())).toContain('Legacy root');
    for (const legacyRoot of ['controllers', 'tools']) {
      const legacy = write(`src/${legacyRoot}/session.ts`, 'export const legacy = true;');
      expect(poFolderLayout.check?.(legacy, root, boundaryContext())).toContain('Legacy root');
    }
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toBeNull();
  });
  it('rejects retired TUI presentation and model dependencies on it', () => {
    const view = write(
      'src/tui/view.ts',
      "import { state } from '../models/state'; export const render = () => state;",
    );
    const model = write('src/models/state.ts', "import { render } from '../tui/view'; export const state = render();");
    expect(poFolderLayout.check?.(view, root, boundaryContext())).toContain('Legacy root');
    expect(poLayerBoundary.check?.(model, root, boundaryContext())).toContain('forbidden dependencies');
  });

  it('allows a plain service implementation without allowing a service-owned host connection', () => {
    const file = write('src/services/config/index.ts', 'export class Config { read() { return 1; } }');
    expect(serviceBoundary.check?.(file, root, boundaryContext())).toBeNull();
    const bootstrap = write(
      'src/services/bootstrap/index.ts',
      "import { connectPoExtensionRunnerHost } from '@agimon-ai/po-core/extensionRunnerHost'; export const connect = (pi) => connectPoExtensionRunnerHost(pi, 'demo');",
    );
    expect(noAmbientHostAccess.check?.(bootstrap, root, boundaryContext())).toContain('connectPoExtensionRunnerHost');
  });

  it('allows verified Pi formatting utilities in services while rejecting host APIs and dynamic imports', () => {
    const utility = write(
      'src/services/read/index.ts',
      "import { CONFIG_DIR_NAME, loadSkillsFromDir, formatSkillsForPrompt, createSyntheticSourceInfo, getAgentDir, loadSkills, stripFrontmatter, truncateHead, formatSize, buildSessionContext, DEFAULT_COMPACTION_SETTINGS, generateSummary, sessionEntryToContextMessages, serializeConversation, isAssistantMessageWithUsage } from '@earendil-works/pi-coding-agent'; export const read = () => formatSize(1);",
    );
    expect(serviceBoundary.check?.(utility, root, boundaryContext())).toBeNull();
    fs.writeFileSync(
      utility,
      "import { createReadToolDefinition } from '@earendil-works/pi-coding-agent'; export const read = createReadToolDefinition('/tmp');",
    );
    expect(serviceBoundary.check?.(utility, root, boundaryContext())).toContain('forbidden dependencies');
    fs.writeFileSync(
      utility,
      "import { formatSize } from '@earendil-works/pi-coding-agent'; export const host = import('@earendil-works/pi-coding-agent');",
    );
    expect(serviceBoundary.check?.(utility, root, boundaryContext())).toContain('forbidden dependencies');
  });

  it('keeps Pi host APIs scoped to the foundation adapter', () => {
    const source =
      "import { SessionManager } from '@earendil-works/pi-coding-agent'; export const manager = SessionManager;";
    const foundation = 'packages/foundations/po-pi-extension/src/services';
    const allowed = write(`${foundation}/piExtensionHost/index.ts`, source);
    expect(serviceBoundary.check?.(allowed, root, boundaryContext())).toBeNull();
    for (const directory of [`${foundation}/unrelated`, 'packages/core/po-agent/src/services/piExtensionHost']) {
      expect(serviceBoundary.check?.(write(`${directory}/index.ts`, source), root, boundaryContext())).toContain(
        'forbidden dependencies',
      );
    }
  });

  it('lets services take only the po-agent env contracts and portable entries', () => {
    const service = write(
      'src/services/edit/index.ts',
      "import { ok } from '@agimon-ai/po-agent/env'; export const edit = ok;",
    );
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toBeNull();
    fs.writeFileSync(
      service,
      "import { countTokens } from '@agimon-ai/po-agent/tokenCount'; export const c = countTokens;",
    );
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toBeNull();
    fs.writeFileSync(service, "import { harness } from '@agimon-ai/po-agent/harness'; export const h = harness;");
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toContain('@agimon-ai/po-agent/harness');
    fs.writeFileSync(
      service,
      "import { NodeExecutionEnv } from '@agimon-ai/po-host-node'; export const e = NodeExecutionEnv;",
    );
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toBeNull();
    fs.writeFileSync(service, "import { createSession } from '@agimon-ai/po-agent'; export const s = createSession;");
    expect(serviceBoundary.check?.(service, root, boundaryContext())).toContain('@agimon-ai/po-agent');
  });

  it('blocks service imports from adapters and containers', () => {
    const service = write(
      'src/services/runService.ts',
      [
        "import fs from 'node:fs';",
        "import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';",
        "import { adapter } from '../adapters/runAdapter.ts';",
        "import { createContainer } from '../container/createContainer.ts';",
      ].join('\n'),
    );

    expect(serviceBoundary.check?.(service, root, boundaryContext())).toContain('forbidden dependencies');
  });

  it('permits service dependencies on services, types, schemas, and abstract external packages', () => {
    const service = write(
      'src/services/runService.ts',
      [
        "import type { Run } from '../types/run.ts';",
        "import { RunSchema } from '../schemas/run.ts';",
        "import { plan } from './planService.ts';",
        "import type { Logger } from '@agimon-ai/po-log';",
      ].join('\n'),
    );

    expect(serviceBoundary.check?.(service, root, boundaryContext())).toBeNull();
  });

  it('requires runtime schema construction under schemas', () => {
    const misplaced = write(
      'src/services/schema.ts',
      "import { Type } from 'typebox'; export const Run = Type.String();",
    );
    const canonical = write('src/schemas/run.ts', "import { Type } from 'typebox'; export const Run = Type.String();");

    expect(schemaPlacement.check?.(misplaced, root, boundaryContext())).toContain('src/schemas');
    expect(schemaPlacement.check?.(canonical, root, boundaryContext())).toBeNull();
  });

  it('requires Effect data types and Error subclasses under dataTypes', () => {
    const tagged = write(
      'src/services/runner/failure.ts',
      "import { Data } from 'effect'; export class RunFailure extends Data.TaggedError('RunFailure')<{}> {}",
    );
    const enumType = write(
      'src/models/state.ts',
      "import type { Data } from 'effect'; export type State = Data.TaggedEnum<{ Idle: {} }>;",
    );
    const brand = write(
      'src/schemas/id.ts',
      "import * as Brand from 'effect/Brand'; export const RunId = Brand.nominal<string & Brand.Brand<'RunId'>>();",
    );
    const errorSubclass = write('src/services/runner/timeout.ts', 'export class RunTimeout extends Error {}');
    const unrelated = write(
      'src/services/runner/data.ts',
      'const Data = { Class: class {} }; export class Row extends Data.Class {}',
    );
    const canonical = write(
      'src/dataTypes/runFailure.ts',
      "import { Data } from 'effect'; export class RunFailure extends Data.TaggedError('RunFailure')<{}> {}",
    );

    expect(dataTypePlacement.check?.(tagged, root, boundaryContext())).toContain('Data.TaggedError');
    expect(dataTypePlacement.check?.(enumType, root, boundaryContext())).toContain('Data.TaggedEnum');
    expect(dataTypePlacement.check?.(brand, root, boundaryContext())).toContain('Brand.nominal');
    expect(dataTypePlacement.check?.(errorSubclass, root, boundaryContext())).toContain('extending Error');
    expect(dataTypePlacement.check?.(unrelated, root, boundaryContext())).toBeNull();
    expect(dataTypePlacement.check?.(canonical, root, boundaryContext())).toBeNull();
  });

  it.each([
    [
      'aliased effect module',
      "import { Data as D } from 'effect'; export class Fail extends D.TaggedError('Fail')<{}> {}",
      'Data.TaggedError',
    ],
    [
      'Schema.TaggedError',
      "import { Schema } from 'effect'; export class Fail extends Schema.TaggedError<Fail>()('Fail', {}) {}",
      'Schema.TaggedError',
    ],
    [
      'Data.Class',
      "import { Data } from 'effect'; export class Row extends Data.Class<{ id: string }> {}",
      'Data.Class',
    ],
    [
      'named subpath constructor',
      "import { TaggedError } from 'effect/Data'; export class Fail extends TaggedError('Fail')<{}> {}",
      'Data.TaggedError',
    ],
    [
      'aliased subpath constructor',
      "import { TaggedError as Tagged } from 'effect/Data'; export class Fail extends Tagged('Fail')<{}> {}",
      'Data.TaggedError',
    ],
    [
      'named subpath tagged enum',
      "import type { TaggedEnum } from 'effect/Data'; export type State = TaggedEnum<{ Idle: {} }>;",
      'Data.TaggedEnum',
    ],
    [
      'named subpath schema error',
      "import { TaggedErrorClass } from 'effect/Schema'; export class Fail extends TaggedErrorClass<Fail>()('Fail', {}) {}",
      'Schema.TaggedErrorClass',
    ],
    [
      'named subpath brand',
      "import { nominal } from 'effect/Brand'; export const RunId = nominal<string>();",
      'Brand.nominal',
    ],
    ['globalThis.Error', 'export class Fail extends globalThis.Error {}', 'extending globalThis.Error'],
    ['globalThis.TypeError', 'export class Fail extends globalThis.TypeError {}', 'extending globalThis.TypeError'],
  ])('flags %s outside dataTypes', (_label, source, expected) => {
    const file = write('src/services/runner/declared.ts', source);
    expect(dataTypePlacement.check?.(file, root, boundaryContext())).toContain(expected);
  });

  it.each([
    ['unrelated subpath import', "import { pipe } from 'effect/Function'; export const run = pipe(1, (n) => n);"],
    ['unrelated global property', 'const host = { Error: class {} }; export class Fail extends host.Error {}'],
    ['non-constructor subpath name', "import { struct } from 'effect/Data'; export const row = struct({ id: 1 });"],
  ])('ignores %s', (_label, source) => {
    const file = write('src/services/runner/plain.ts', source);
    expect(dataTypePlacement.check?.(file, root, boundaryContext())).toBeNull();
  });

  it.each([
    [
      'named import from /dataTypes/ path',
      "import { BaseFailure } from '../dataTypes/base.js'; export class ChildFailure extends BaseFailure {}",
      'a class extending BaseFailure',
    ],
    [
      'named import from relative ../dataTypes barrel',
      "import { BaseFailure } from '../dataTypes'; export class ChildFailure extends BaseFailure {}",
      'a class extending BaseFailure',
    ],
    [
      'namespace import from ../dataTypes',
      "import * as dt from '../dataTypes/index.js'; export class ChildFailure extends dt.BaseFailure {}",
      'a class extending dt.BaseFailure',
    ],
    [
      'same-file class extending builtin Error',
      'export class Child extends LocalBase {} class LocalBase extends Error {}',
      'a class extending LocalBase',
    ],
    [
      'same-file recursive chain to builtin Error',
      'export class Leaf extends MidBase {} class MidBase extends RootBase {} class RootBase extends Error {}',
      'a class extending MidBase',
    ],
    [
      'same-file class extending Data.Error',
      "import { Data } from 'effect'; export class Child extends LocalBase {} class LocalBase extends Data.Error<{}> {}",
      'a class extending LocalBase',
    ],
    [
      'imported class whose name ends with Error',
      "import { PoProtocolError } from '@agimon-ai/po-contract'; export class ModelGatewayError extends PoProtocolError {}",
      'a class extending PoProtocolError',
    ],
  ])('flags %s outside dataTypes', (_label, source, expected) => {
    const file = write('src/services/runner/localError.ts', source);
    expect(dataTypePlacement.check?.(file, root, boundaryContext())).toContain(expected);
  });

  it('ignores non-error local class inheritance and handles heritage cycles safely', () => {
    const plain = write(
      'src/services/runner/plainSub.ts',
      'class PlainBase {} export class PlainChild extends PlainBase {}',
    );
    const cycle = write('src/services/runner/cycle.ts', 'class Alpha extends Beta {} class Beta extends Alpha {}');
    expect(dataTypePlacement.check?.(plain, root, boundaryContext())).toBeNull();
    expect(dataTypePlacement.check?.(cycle, root, boundaryContext())).toBeNull();
  });

  it('requires a default factory for a host entry under src/exports', () => {
    const entry = write(
      'src/extensions/notifications.ts',
      [
        "import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';",
        'export function notifications(_pi: ExtensionAPI): void {}',
      ].join('\n'),
    );

    expect(piExtensionDefaultFactory.check?.(entry, root, boundaryContext())).toContain('default factory');
  });

  it('accepts a named factory with a default host alias', () => {
    const entry = write(
      'src/extensions/notifications.ts',
      [
        "import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';",
        'export function notifications(_pi: ExtensionAPI): void {}',
        'export { notifications as default };',
      ].join('\n'),
    );

    expect(piExtensionDefaultFactory.check?.(entry, root, boundaryContext())).toBeNull();
  });

  it('accepts a default factory returned by a factory creator', () => {
    write('package.json', JSON.stringify({ pi: { extensions: ['./dist/extensions/pi.mjs'] } }));
    const entry = write(
      'src/extensions/pi.ts',
      ['const createExtension = (): (() => void) => () => {};', 'export default createExtension();'].join('\n'),
    );

    expect(piExtensionDefaultFactory.check?.(entry, root, boundaryContext())).toBeNull();
  });

  it('allows non-entry helpers beside host-loaded entries', () => {
    const helper = write(
      'src/extensions/shellTitleController.ts',
      'export function createShellTitleController(): object { return {}; }',
    );

    expect(piExtensionDefaultFactory.check?.(helper, root, boundaryContext())).toBeNull();
  });

  it('detects a missing default in current and legacy discovery source paths', () => {
    write(
      'package.json',
      JSON.stringify({
        pi: { extensions: ['./dist/extensions/pi.mjs'] },
        exports: { './extensions/pi': { import: './dist/extensions/pi.mjs' } },
      }),
    );
    const legacy = write('src/exports/extensions/pi.ts', 'export function activate(): void {}');
    const canonical = write('src/extensions/pi.ts', 'export function activate(): void {}');

    expect(piExtensionDefaultFactory.check?.(canonical, root, boundaryContext())).toContain('default factory');
    expect(piExtensionDefaultFactory.check?.(legacy, root, boundaryContext())).toContain('default factory');
  });

  it('derives thin Pi adapters from discovery metadata instead of a fixed path', () => {
    write('package.json', JSON.stringify({ pi: { extensions: ['./dist/extensions/custom.mjs'] } }));
    const entry = write('src/extensions/custom.ts', 'export interface RuntimeState {}');
    const helper = write('src/extensions/pi.ts', 'export interface RuntimeState {}');

    expect(thinPiAdapter.check?.(entry, root, boundaryContext())).toContain('too broad');
    expect(thinPiAdapter.check?.(helper, root, boundaryContext())).toBeNull();
  });

  it('rejects feature-package imports from Po composition and honors custom package scopes', () => {
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-cli' }));
    const composition = write(
      'src/controllers/composition.ts',
      [
        "import { loadModes } from '@agimon-ai/po-config/presets';",
        "import { run } from '@agimon-ai/po-runner';",
        'export { loadModes, run };',
      ].join('\n'),
    );

    expect(poCleanArchitectureBoundary.check?.(composition, root, boundaryContext())).toContain('@agimon-ai/po-runner');

    const resourceAdapter = write(
      'src/services/mcpSessionEnvironment/index.ts',
      "import { sessionConfigEnvironment } from '@agimon-ai/po-mcp'; export { sessionConfigEnvironment };",
    );
    expect(poCleanArchitectureBoundary.check?.(resourceAdapter, root, boundaryContext())).toBeNull();

    write('package.json', JSON.stringify({ name: '@scope/host' }));
    const customComposition = write(
      'src/controllers/customComposition.ts',
      "import { feature } from '@scope/feature-search'; export { feature };",
    );
    expect(
      poCleanArchitectureBoundary.check?.(
        customComposition,
        root,
        boundaryContext({
          compositionPackages: ['@scope/host'],
          fixedCorePackages: ['@scope/host'],
          infrastructurePackages: [],
          featurePackagePrefixes: ['@scope/feature-'],
        }),
      ),
    ).toContain('@scope/feature-search');
  });

  it('rejects legacy extensions/po files, exports, and build entries', () => {
    write('package.json', JSON.stringify({ name: '@scope/package' }));
    const legacySource = write('src/extensions/po.ts', 'export default function legacy(): void {}');
    expect(poCleanArchitectureBoundary.check?.(legacySource, root, boundaryContext())).toContain(
      'legacy extensions/po file',
    );

    const manifest = write(
      'package.json',
      JSON.stringify({ name: '@scope/package', exports: { './extensions/po': './dist/extensions/po.mjs' } }),
    );
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain(
      'legacy extensions/po export',
    );

    const buildConfig = write('tsdown.config.ts', "export default { entry: ['src/extensions/po.ts'] };");
    expect(poCleanArchitectureBoundary.check?.(buildConfig, root, boundaryContext())).toContain(
      'legacy extensions/po build entry',
    );
  });

  it('rejects public native or Effect ABI surfaces and po-capabilities references', () => {
    const manifest = write(
      'package.json',
      JSON.stringify({
        name: '@scope/package',
        exports: { './native-kernel': './dist/native-kernel.mjs' },
        dependencies: { '@agimon-ai/po-capabilities': '1.0.0' },
      }),
    );
    const manifestResult = poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext());
    expect(manifestResult).toContain('public native/extension runner ABI export');
    expect(manifestResult).toContain('po-capabilities');

    write('package.json', JSON.stringify({ name: '@scope/package' }));
    const publicSource = write('src/exports/index.ts', 'export interface NativeKernel { ready: boolean }');
    expect(poCleanArchitectureBoundary.check?.(publicSource, root, boundaryContext())).toContain(
      'public source exports native/extension runner ABI',
    );
  });

  it('lets the kernel package export its own vocabulary and still bans it elsewhere', () => {
    const abiViolation = (file: string): string =>
      poCleanArchitectureBoundary.check?.(file, root, boundaryContext()) ?? '';

    write('package.json', JSON.stringify({ name: '@agimon-ai/po-core' }));
    const owned = write('src/exports/index.ts', "export type { PoKernel, KernelSlotSink } from '../types/kernel.ts';");
    expect(abiViolation(owned)).not.toContain('public source exports native/extension runner ABI');

    // The owner is exempt for 'kernel' only, never for the rest of the ABI.
    const stillBanned = write('src/exports/index.ts', "export type { CordisRoot } from '../types/cordis.ts';");
    expect(abiViolation(stillBanned)).toContain('public source exports native/extension runner ABI');

    write('package.json', JSON.stringify({ name: '@scope/package' }));
    const borrowed = write('src/exports/index.ts', 'export interface KernelSlot { name: string }');
    expect(abiViolation(borrowed)).toContain('public source exports native/extension runner ABI');
  });

  it('allows only the contracts package to publish the shared extension runner host boundary', () => {
    const contractsManifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-core',
        exports: { './cordis-host': './dist/extensionRunnerHost.mjs' },
      }),
    );
    expect(poCleanArchitectureBoundary.check?.(contractsManifest, root, boundaryContext())).toBeNull();

    const featureManifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-example',
        exports: { './cordis-host': './dist/extensionRunnerHost.mjs' },
      }),
    );
    expect(poCleanArchitectureBoundary.check?.(featureManifest, root, boundaryContext())).toContain(
      'public native/extension runner ABI export',
    );
  });

  it('allows the generated React Native frontend entry but no other native export', () => {
    const manifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-example',
        exports: { './extensions/native': { import: './dist/extensions/native.mjs' } },
      }),
    );
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext()) ?? '').not.toContain(
      'public native/extension runner ABI export',
    );

    write(
      'package.json',
      JSON.stringify({ name: '@agimon-ai/po-example', exports: { './native': './dist/native.mjs' } }),
    );
    expect(poCleanArchitectureBoundary.check?.(path.join(root, 'package.json'), root, boundaryContext())).toContain(
      'public native/extension runner ABI export',
    );
  });
  it('rejects fixed feature maps and feature declarations in foundation packages', () => {
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-cli' }));
    const fixedMap = write(
      'src/services/composition.ts',
      "const featureMap = { workflow: '@agimon-ai/po-workflow' }; export { featureMap };",
    );
    expect(poCleanArchitectureBoundary.check?.(fixedMap, root, boundaryContext())).toContain(
      'fixed feature maps or slots',
    );

    const foundationManifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-core',
        dependencies: { '@agimon-ai/po-task': '1.0.0' },
      }),
    );
    expect(poCleanArchitectureBoundary.check?.(foundationManifest, root, boundaryContext())).toContain(
      'foundation package declares feature dependencies',
    );

    const foundationSource = write(
      'src/types/features.ts',
      'export const featurePackages = ["@agimon-ai/po-task"] as const;',
    );
    expect(poCleanArchitectureBoundary.check?.(foundationSource, root, boundaryContext())).toContain(
      'foundation package declares fixed features',
    );
  });

  it('rejects retired Po Pi metadata without requiring it from native feature packages', () => {
    const manifest = write('package.json', JSON.stringify({ name: '@agimon-ai/po-example' }));
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toBeNull();
    for (const pi of [{ extensions: [] }, { extensions: ['./dist/extensions/pi.mjs'] }]) {
      fs.writeFileSync(manifest, JSON.stringify({ name: '@agimon-ai/po-example', pi }));
      expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain(
        'Pi entries are retired',
      );
    }
  });

  it('rejects retired Po entry and helper imports without restricting third-party SDK factories', () => {
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-example' }));
    const entry = write('src/extensions/pi.ts', 'export default function extension(pi) {}');
    const helper = write(
      'src/services/runtime/index.ts',
      "import { definePiExtension } from '@agimon-ai/po-core/piExtension';",
    );
    for (const file of [entry, helper])
      expect(poCleanArchitectureBoundary.check?.(file, root, boundaryContext())).toContain(
        'Pi authoring entries and helpers are retired',
      );
    write('package.json', JSON.stringify({ name: '@third-party/provider' }));
    expect(poCleanArchitectureBoundary.check?.(entry, root, boundaryContext())).toBeNull();
    expect(piExtensionDefaultFactory.check?.(entry, root)).toBeNull();
  });

  it('accepts only source-backed native-only packages', () => {
    const native = {
      name: '@agimon-ai/po-example',
      poServer: { entry: './generated/server.ts', dist: './dist/extensions/server.mjs', scopes: ['session'] },
      exports: {
        './extensions/server': {
          types: './dist/extensions/server.d.mts',
          import: './dist/extensions/server.mjs',
          require: './dist/extensions/server.cjs',
        },
      },
    };
    const manifest = write('package.json', JSON.stringify(native));
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain('poServer');
    write('src/extensions/workspaces/sessions/(backend)/root.server.ts', 'export default {};');
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toBeNull();
    for (const poServer of [
      {},
      { ...native.poServer, dist: './dist/missing.mjs' },
      { ...native.poServer, scopes: [] },
      { ...native.poServer, entry: './generated/missing.ts' },
    ]) {
      fs.writeFileSync(manifest, JSON.stringify({ ...native, poServer }));
      expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain('poServer');
    }
    fs.writeFileSync(manifest, JSON.stringify({ ...native, exports: {} }));
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain('exports');
    fs.writeFileSync(manifest, JSON.stringify({ ...native, pi: { extensions: [] } }));
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toContain('Pi entries are retired');
    fs.writeFileSync(manifest, JSON.stringify(native));
    // A retired terminal route no longer generates a Pi entry, so it cannot demand one.
    write('src/extensions/workspaces/sessions/(backend)/hook/agentEnd.cli.ts', 'export default {};');
    expect(poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext())).toBeNull();
  });

  it('requires a public publishable package shape and closed exports', () => {
    const valid = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-example',
        type: 'module',
        files: ['dist'],
        exports: { '.': { import: './dist/index.mjs', require: './dist/index.cjs' } },
        publishConfig: { access: 'public' },
      }),
    );
    expect(poPackageShape.check?.(valid, root, boundaryContext())).toBeNull();

    fs.writeFileSync(
      valid,
      JSON.stringify({ private: true, type: 'module', files: ['dist'], exports: { './*': './dist/*' } }),
    );
    expect(poPackageShape.check?.(valid, root, boundaryContext())).toContain('private: true is not allowed');
  });

  describe('service purity', () => {
    it('allows services to own time, randomness, timers and process state', () => {
      const clock = write('src/services/expiry.ts', 'export const expired = (at: number) => at < Date.now();');
      const stamp = write('src/services/stamp.ts', 'export const stamp = () => new Date();');
      const timer = write('src/services/retry.ts', 'export const retry = (run: () => void) => setTimeout(run, 10);');
      const environment = write('src/services/mode.ts', 'export const mode = () => process.env.MODE;');
      const pure = write('src/services/expiryPure.ts', 'export const expired = (at: number, now: number) => at < now;');

      expect(noAmbientHostAccess.check?.(clock, root, boundaryContext())).toBeNull();
      expect(noAmbientHostAccess.check?.(stamp, root, boundaryContext())).toBeNull();
      expect(noAmbientHostAccess.check?.(timer, root, boundaryContext())).toBeNull();
      expect(noAmbientHostAccess.check?.(environment, root, boundaryContext())).toBeNull();
      expect(noAmbientHostAccess.check?.(pure, root, boundaryContext())).toBeNull();
    });

    it('rejects service-owned host bootstrap and native Pi registration', () => {
      const service = write(
        'src/services/session/index.ts',
        `
        import { connectPoExtensionRunnerHost } from '@agimon-ai/po-core/extensionRunnerHost';
        import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
        export function start(pi: ExtensionAPI) { connectPoExtensionRunnerHost(pi, 'test'); pi.on('session_start', handler); }
      `,
      );
      expect(noAmbientHostAccess.check?.(service, root, boundaryContext())).toContain('connectPoExtensionRunnerHost');
      expect(noAmbientHostAccess.check?.(service, root, boundaryContext())).toContain('Pi.on');
    });

    it('ignores ambient reads outside src/services and in pure re-export modules', () => {
      const adapter = write('src/controllers/clock.ts', 'export const now = () => Date.now();');
      const facade = write('src/services/index.ts', "export { expired } from './expiry.ts';");

      expect(noAmbientHostAccess.check?.(adapter, root, boundaryContext())).toBeNull();
      expect(noAmbientHostAccess.check?.(facade, root, boundaryContext())).toBeNull();
    });
  });

  describe('service directory shape', () => {
    function manifestWithServices(name: string, tree: Record<string, string>): string {
      for (const [relativePath, source] of Object.entries(tree)) write(relativePath, source);
      return write('package.json', JSON.stringify({ name }));
    }

    it('requires service folders and an index entry even for a single service', () => {
      const manifest = manifestWithServices('@agimon-ai/po-voice', {
        'src/services/voice/type.ts': 'export interface Voice { capture(): void }',
        'src/services/voice/capture.ts': 'export const capture = true;',
      });
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toContain('index.ts entry');
      write('src/services/voice/index.ts', 'export function capture() {}');
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toBeNull();
    });

    it('accepts a Node-only sync entry but still requires an index for shared sources', () => {
      const manifest = manifestWithServices('@agimon-ai/po-runner', {
        'src/services/host/sync.ts': 'export const host = true;',
        'src/services/host/type.ts': 'export type Host = boolean;',
        'src/services/host/client/sync.ts': 'export const client = true;',
      });
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toBeNull();
      write('src/services/host/shared.ts', 'export const shared = true;');
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toContain('index.ts entry');
    });

    it('rejects flat services and accepts several named service folders', () => {
      const manifest = manifestWithServices('@agimon-ai/po-plan', {
        'src/services/planner.ts': 'export const plan = true;',
      });
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toContain('Move flat service files');
      fs.unlinkSync(path.join(root, 'src/services/planner.ts'));
      write('src/services/history/index.ts', 'export const store = true;');
      write('src/services/runs/index.ts', 'export const queue = true;');
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toBeNull();
    });

    it('stays quiet when the package declares no services at all', () => {
      const manifest = write('package.json', JSON.stringify({ name: '@agimon-ai/po-plan' }));
      expect(flatServiceLayout.check?.(manifest, root, boundaryContext())).toBeNull();
    });
  });

  describe('ports and forwarding', () => {
    it('requires service ports in a separate type contract', () => {
      const adapter = write(
        'src/services/historyStore/index.ts',
        'export interface IHistoryStore { read(): string }\nexport class HistoryStore implements IHistoryStore { read() { return ""; } }',
      );
      const implementation = write(
        'src/services/queueStore/index.ts',
        "import type { IQueueStore } from '../types/ports.ts';\nexport class QueueStore implements IQueueStore {}",
      );

      expect(portsDeclaredInTypes.check?.(adapter, root, boundaryContext())).toContain('Move IHistoryStore');
      expect(portsDeclaredInTypes.check?.(implementation, root, boundaryContext())).toBeNull();
    });

    it('accepts local service type contracts and shared types', () => {
      for (const location of ['src/services/history/type.ts', 'src/types/history.ts']) {
        const file = write(location, 'export interface IHistoryStore { read(): string }');
        expect(portsDeclaredInTypes.check?.(file, root, boundaryContext())).toBeNull();
      }
      const implementation = write(
        'src/services/history/index.ts',
        'export interface IHistoryStore { read(): string }',
      );
      expect(portsDeclaredInTypes.check?.(implementation, root, boundaryContext())).toContain('type.ts');
    });

    it('rejects a module that exists only to forward another', () => {
      const forwarder = write('src/services/legacyQueue.ts', "export * from './queue.ts';");
      const published = write('src/exports/queue.ts', "export * from '../services/queue.ts';");
      const real = write('src/services/queue.ts', 'export const queue = true;');

      expect(noForwardingModule.check?.(forwarder, root, boundaryContext())).toContain('only forwards another');
      expect(noForwardingModule.check?.(published, root, boundaryContext())).toBeNull();
      expect(noForwardingModule.check?.(real, root, boundaryContext())).toBeNull();
    });
  });

  describe('package tier ordering', () => {
    // A miniature workspace: each package sits in the directory group that sets its tier.
    const LOCATIONS: Record<string, string> = {
      '@agimon-ai/po-core': 'packages/core/po-core',
      '@agimon-ai/po-build': 'packages/core/po-build',
      '@agimon-ai/po-mcp-proxy': 'packages/utils/po-mcp-proxy',
      '@agimon-ai/po-logsink': 'packages/tooling/po-logsink',
      '@agimon-ai/po-config': 'packages/foundations/po-config',
      '@agimon-ai/po-ui': 'packages/foundations/po-ui',
      '@agimon-ai/po-domain': 'packages/foundations/po-domain',
      '@agimon-ai/po-mcp': 'packages/default/po-mcp',
      '@agimon-ai/po-autocompact': 'packages/foundations/po-autocompact',
      '@agimon-ai/po-voice': 'packages/modes/po-voice',
      '@agimon-ai/po-task': 'layers/agent/po-task',
      '@agimon-ai/po-identity': 'packages/clients/po-identity',
      '@agimon-ai/po-web': 'packages/clients/po-web',
      '@agimon-ai/po-cli': 'packages/cli/po-cli',
      '@agimon-ai/mcp-proxy': 'packages/tooling/mcp-proxy',
    };

    /** Writes the workspace and returns the package root of `name`. */
    function packageFor(name: string, dependencies: Record<string, string> = {}): string {
      write('pnpm-workspace.yaml', "packages: ['packages/*/*', 'layers/*/*']\n");
      for (const [other, location] of Object.entries(LOCATIONS)) {
        write(`${location}/package.json`, JSON.stringify({ name: other, ...(other === name ? { dependencies } : {}) }));
      }
      return path.join(root, LOCATIONS[name]!);
    }

    function check(name: string, dependencies: Record<string, string> = {}): string | null | undefined {
      const packageRoot = packageFor(name, dependencies);
      return packageLayerOrder.check?.(path.join(packageRoot, 'package.json'), packageRoot, boundaryContext());
    }

    it('allows a package to depend on its own tier and every tier below it', () => {
      expect(
        check('@agimon-ai/po-autocompact', {
          '@agimon-ai/po-config': 'workspace:*',
          '@agimon-ai/po-core': 'workspace:*',
          '@agimon-ai/po-domain': 'workspace:*',
          '@agimon-ai/po-ui': 'workspace:*',
        }),
      ).toBeNull();
    });

    it('keeps autocompact below selectable extensions', () => {
      expect(check('@agimon-ai/po-autocompact', { '@agimon-ai/po-task': 'workspace:*' })).toContain(
        'depends on a higher tier: @agimon-ai/po-task',
      );
    });

    it('treats the extension build preset as a contracts-tier build dependency', () => {
      expect(check('@agimon-ai/po-config', { '@agimon-ai/po-build': 'workspace:*' })).toBeNull();
    });
    it('allows core telemetry to depend on the standalone sink library', () => {
      expect(check('@agimon-ai/po-core', { '@agimon-ai/po-logsink': 'workspace:*' })).toBeNull();
    });

    it('allows the MCP adapter to depend on the standalone proxy runtime', () => {
      expect(check('@agimon-ai/po-mcp', { '@agimon-ai/po-mcp-proxy': 'workspace:*' })).toBeNull();
    });
    it('rejects the platform tier depending on an extension', () => {
      expect(check('@agimon-ai/po-config', { '@agimon-ai/po-voice': 'workspace:*' })).toContain(
        '@agimon-ai/po-config is a platform package and depends on a higher tier: @agimon-ai/po-voice',
      );
    });

    it('derives a foundation tier from its directory and rejects a layer import', () => {
      expect(check('@agimon-ai/po-domain', { '@agimon-ai/po-task': 'workspace:*' })).toContain(
        '@agimon-ai/po-domain is a integration package and depends on a higher tier: @agimon-ai/po-task',
      );
    });

    it('lets a client shell depend on client libraries and compose layer packages as a host', () => {
      expect(check('@agimon-ai/po-web', { '@agimon-ai/po-identity': 'workspace:*' })).toBeNull();
      expect(check('@agimon-ai/po-web', { '@agimon-ai/po-task': 'workspace:*' })).toBeNull();
    });

    it('names the nx cycle when an extension reaches for the host', () => {
      expect(check('@agimon-ai/po-domain', { '@agimon-ai/po-cli': 'workspace:*' })).toContain(
        'makes the nx project graph cyclic',
      );
    });

    it('catches an upward import that the manifest never declared', () => {
      const packageRoot = packageFor('@agimon-ai/po-ui');
      const source = write(
        `${LOCATIONS['@agimon-ai/po-ui']}/src/tui/matrixPicker.ts`,
        "import { applyDomains } from '@agimon-ai/po-cli/services';",
      );
      expect(packageLayerOrder.check?.(source, packageRoot, boundaryContext())).toContain('@agimon-ai/po-cli');
    });

    it('leaves the host and unranked packages alone', () => {
      expect(
        check('@agimon-ai/po-cli', {
          '@agimon-ai/po-voice': 'workspace:*',
          '@earendil-works/pi-coding-agent': '1.0.0', // earendil-deps-ignore: any version
        }),
      ).toBeNull();
      expect(check('@agimon-ai/mcp-proxy', { '@agimon-ai/po-cli': 'workspace:*' })).toBeNull();
    });
  });

  describe('fixed core dependency declarations', () => {
    it('keeps the fixed core default equal to the po-core list', () => {
      const source = fs.readFileSync(
        path.resolve(import.meta.dirname, '../../../../core/po-core/src/constants/fixedCore.ts'),
        'utf8',
      );
      const canonical = [...source.matchAll(/'(@agimon-ai\/[^']+)'/gu)].map((match) => match[1]);
      expect([...DEFAULT_FIXED_CORE_PACKAGES].sort()).toEqual(canonical.sort());
    });
    it('requires the composition package to depend on fixed core packages that exist beside it', () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workspace-'));
      const hostRoot = path.join(workspace, 'po');
      const coreRoot = path.join(workspace, 'po-domain');
      for (const directory of [hostRoot, coreRoot]) fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(coreRoot, 'package.json'),
        JSON.stringify({ name: '@agimon-ai/po-domain', pi: { extensions: ['./dist/extensions/pi.mjs'] } }),
      );
      const hostManifest = path.join(hostRoot, 'package.json');
      const writeHost = (dependencies: Record<string, string>): void => {
        fs.writeFileSync(hostManifest, JSON.stringify({ name: '@agimon-ai/po-cli', dependencies }));
      };

      writeHost({});
      expect(poCleanArchitectureBoundary.check?.(hostManifest, hostRoot, boundaryContext())).toContain(
        'fixed core packages missing from dependencies: @agimon-ai/po-domain',
      );

      writeHost({ '@agimon-ai/po-domain': 'workspace:*' });
      const declared = poCleanArchitectureBoundary.check?.(hostManifest, hostRoot, boundaryContext());
      expect(declared ?? '').not.toContain('fixed core packages missing');

      fs.rmSync(workspace, { recursive: true, force: true });
    });

    it('stays quiet about fixed core packages a migration has not created yet', () => {
      const manifest = write('package.json', JSON.stringify({ name: '@agimon-ai/po-cli', dependencies: {} }));
      const violations = poCleanArchitectureBoundary.check?.(manifest, root, boundaryContext());
      expect(violations ?? '').not.toContain('fixed core packages missing');
    });
  });

  describe('server plugin shape', () => {
    it('accepts explicit scopes', () => {
      const file = write(
        'src/extensions/server.ts',
        'export const demoServerPlugin = defineEffectServerPlugin({ name: "demo", providerOverrides: composeServerProviderOverrides(rootSession), host: { channels: [createChannel] }, session: { api: [api] } });',
      );
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toBeNull();
    });
    it('accepts the contracts a generated entry provides and rejects a root-level inject', () => {
      const file = write(
        'generated/server.ts',
        'export const serverPlugin = defineEffectServerPlugin({ name: "demo", provides: { host: [contractRuntime] }, session: { roots: [rootSession], contributions: {} } });',
      );
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toBeNull();
      const injecting = write(
        'generated/server.ts',
        'export const serverPlugin = defineEffectServerPlugin({ name: "demo", inject: [PO_X_CONTRACT], session: {} });',
      );
      expect(poServerPluginShape.check?.(injecting, root, boundaryContext())).toContain('inject');
    });
    it('rejects raw lifecycle objects even without a type annotation', () => {
      const file = write('src/extensions/server.ts', 'export const demoServerPlugin = { apply() {} };');
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toContain('must use defineEffectServerPlugin');
    });
    it('rejects legacy apply inside the helper', () => {
      const file = write(
        'src/extensions/server.ts',
        'export const demoServerPlugin = defineEffectServerPlugin({ apply() {} });',
      );
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toContain('remove legacy apply');
    });
    it('rejects nested lifecycle delegation', () => {
      const file = write(
        'src/extensions/server.ts',
        'export const demoServerPlugin = defineEffectServerPlugin({ session: { commands(ctx) { oldPlugin.apply(ctx); } } });',
      );
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toContain('Do not nest plugin.apply');
    });
    it('rejects the retired headless entry file', () => {
      const file = write('src/adapters/headless/facet.ts', 'export const oldPlugin = {};');
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toContain('Remove the legacy headless entry');
    });
    it('ignores unrelated adapters', () => {
      const file = write('src/controllers/other.ts', 'export const demoServerPlugin = { apply() {} };');
      expect(poServerPluginShape.check?.(file, root, boundaryContext())).toBeNull();
    });
  });

  describe('no-sync-config-shims', () => {
    it('rejects sync config shims imported in runtime services and extensions', () => {
      const service = write(
        'src/services/demo/index.ts',
        `import { loadPoConfig, getSessionHarnessState } from '@agimon-ai/po-config';\nexport const x = [loadPoConfig, getSessionHarnessState];`,
      );
      expect(noSyncConfigShims.check?.(service, root, boundaryContext())).toContain(
        'getSessionHarnessState, loadPoConfig',
      );

      const ext = write(
        'src/extensions/workspaces/sessions/(backend)/root.server.ts',
        `import { loadPresetsConfig } from '@agimon-ai/po-config/sync';\nexport const y = loadPresetsConfig;`,
      );
      expect(noSyncConfigShims.check?.(ext, root, boundaryContext())).toContain('loadPresetsConfig');
    });

    it.each([
      "import { readPoConfig } from '@agimon-ai/po-config'; readPoConfig(fs);",
      "import { readPoConfigLayers as load } from '@agimon-ai/po-config/config'; load(fs);",
      "import * as cfg from '@agimon-ai/po-config'; cfg.readPoConfigLenient(fs);",
      "import { loadDomainsAsync as domains } from '@agimon-ai/po-config/domains'; domains(fs, root, io, home, env);",
      "import * as cfg from '@agimon-ai/po-config/domains'; cfg.resolvePluginEntries(root, names, [], home, undefined);",
      "import { readBrowseSettings as browse } from '@agimon-ai/po-browse-tool'; browse({});",
      "import { readHostMarketplaceOrigin } from '@agimon-ai/po-config/domains'; readHostMarketplaceOrigin(fs);",
      "fs.readTextFile('.po/config.yaml');",
      "readFileSync(path.join(home, '.po', 'config.yaml'));",
      'const file = repositoryPoConfigPath(root); readTextIfExists(fs, file, ctx);',
      "import { globalPoConfigPath as host } from '@agimon-ai/po-config'; fs.readFile(host(home));",
      "import { readPoConfigSourcesAsync as load } from '@agimon-ai/po-config/layeredConfig'; load(fs, 'config.yaml');",
    ])('rejects runtime settings bypass: %s', (source) => {
      const file = write('src/services/demo/index.ts', source);
      expect(noSyncConfigShims.check?.(file, root, boundaryContext())).toContain('PO_CONFIG_CONTRACT');
    });

    it('allows the config owner to load and refresh settings', () => {
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-config' }));
      const file = write(
        'src/services/sessionConfig/index.ts',
        "import { readPoConfig } from '@agimon-ai/po-config'; readPoConfig(fs); fs.readTextFile('.po/config.yaml');",
      );
      expect(noSyncConfigShims.check?.(file, root, boundaryContext())).toBeNull();
    });

    it('allows unrelated YAML, config writes, type-only imports, sync.ts modules, and CLI bin/builders', () => {
      const reader = write(
        'src/services/demo/index.ts',
        `import { type readPoConfig, PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
          import { readPoConfigSourcesAsync } from '@agimon-ai/po-config/layeredConfig';
          import { loadDomainsAsync as domains } from '@agimon-ai/po-config/domains';
          domains(fs, root, io, home, env, null);
          domains(fs, root, io, home, env, await authority());
          readPoConfigSourcesAsync(fs, 'guidance.yaml');
          fs.readTextFile('mcp-config.yaml');
          fs.writeTextFile(repositoryPoConfigPath(root), text);
          fs.copyFile('.po/config.yaml', seed);`,
      );
      expect(noSyncConfigShims.check?.(reader, root, boundaryContext())).toBeNull();

      const syncModule = write(
        'src/services/demo/sync.ts',
        `import { loadPoConfig } from '@agimon-ai/po-config/sync';\nexport const ok = loadPoConfig;`,
      );
      expect(noSyncConfigShims.check?.(syncModule, root, boundaryContext())).toBeNull();

      const binFile = write(
        'src/bin/main.ts',
        `import { loadPoConfig } from '@agimon-ai/po-config/sync';\nexport const ok = loadPoConfig;`,
      );
      expect(noSyncConfigShims.check?.(binFile, root, boundaryContext())).toBeNull();
    });
  });
});
