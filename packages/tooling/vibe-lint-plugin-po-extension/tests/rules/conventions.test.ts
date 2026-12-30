import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  disposeExternalSubscriptions,
  poPackageShape,
  noDirectToolActivation,
  noLiveGlobalRegistry,
  noManualExportEntries,
  noProtocolChannelLiterals,
  noRawPiEvents,
  noSameRunnerProtocol,
  piPeerVersion,
  providerOwnedPolicy,
  thinPiAdapter,
} from '../../src/rules/conventions.js';
import { effectPluginBoundary } from '../../src/rules/effectPlugin.js';

const boundaryContext = () => ({ boundary: null });

describe('Po package convention rules', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-conventions-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  function writeManifest(manifest: Record<string, unknown>): string {
    return write('package.json', JSON.stringify(manifest));
  }

  it('reports every invalid publishable package attribute', () => {
    const manifest = writeManifest({
      private: true,
      type: 'commonjs',
      files: [],
      exports: { './*': './dist/*.js' },
      publishConfig: { access: 'restricted' },
    });

    const result = poPackageShape.check?.(manifest, root, boundaryContext());

    expect(result).toContain('private: true is not allowed');
    expect(result).toContain('type must be module');
    expect(result).toContain('files publish allowlist is required');
    expect(result).toContain('publishConfig.access must be public');
    expect(result).toContain('wildcard exports are not allowed');
  });

  it('holds the published Author package to the same public shape', () => {
    const manifest = writeManifest({
      name: '@agimon-ai/po-author',
      private: true,
      type: 'module',
      files: ['dist'],
      exports: { '.': './dist/index.mjs' },
    });

    expect(poPackageShape.check?.(manifest, root, boundaryContext())).toContain('private: true is not allowed');
  });
  it('allows private workspace plugins without publishing metadata but keeps explicit exports', () => {
    const plugin = { name: 'my-metrics', private: true, type: 'module', poServer: {} };
    const exports = { './extensions/server': './dist/extensions/server.mjs' };
    expect(poPackageShape.check?.(writeManifest({ ...plugin, exports }), root, boundaryContext())).toBeNull();
    expect(poPackageShape.check?.(writeManifest(plugin), root, boundaryContext())).toContain(
      'exports must be explicit',
    );
  });

  it('ignores non-manifest files and absent manifests', () => {
    const source = write('src/services/run.ts', 'export const run = true;');

    expect(poPackageShape.check?.(source, root, boundaryContext())).toBeNull();
    expect(poPackageShape.check?.(path.join(root, 'package.json'), root, boundaryContext())).toBeNull();
  });

  it('requires exact Pi dependency pins while allowing unrelated manifests', () => {
    const manifest = writeManifest({
      peerDependencies: {
        '@earendil-works/pi-coding-agent': '^1.4.0',
        '@earendil-works/pi-tui': '1.10.0',
      },
      devDependencies: {
        '@earendil-works/pi-tui': '0.84.0', // earendil-deps-ignore: a deliberately wrong pin
      },
    });

    expect(piPeerVersion.check?.(manifest, root, boundaryContext())).toContain('@earendil-works/pi-coding-agent');

    fs.writeFileSync(
      manifest,
      JSON.stringify({
        peerDependencies: { '@earendil-works/pi-coding-agent': '1.10.0' },
        devDependencies: { '@earendil-works/pi-coding-agent': '1.10.0' },
      }),
    );
    expect(piPeerVersion.check?.(manifest, root, boundaryContext())).toBeNull();
    expect(piPeerVersion.check?.(write('README.md', 'docs'), root, boundaryContext())).toBeNull();
  });

  it('rejects named tsdown entries for discovered public exports', () => {
    const config = write(
      'tsdown.config.ts',
      `export default { entry: { apiContracts: 'src/exports/apiContracts.ts', runtime: 'src/services/runtime.ts' } };`,
    );

    expect(noManualExportEntries.check?.(config, root, boundaryContext())).toContain('apiContracts');

    fs.writeFileSync(
      config,
      `export default { entry: { '*': 'src/exports/**/*.ts', command: 'src/bin/command.ts', generated: 'generated/client.ts', privateArtifact: 'src/private/runtime.ts' } };`,
      'utf8',
    );
    expect(noManualExportEntries.check?.(config, root, boundaryContext())).toBeNull();
    expect(
      noManualExportEntries.check?.(write('src/exports/apiContracts.ts', 'export {};'), root, boundaryContext()),
    ).toBeNull();
  });

  it('rejects named src/exports entries in raw defineConfig calls', () => {
    const config = write(
      'tsdown.config.ts',
      `export default defineConfig({ entry: { apiContracts: 'src/exports/apiContracts.ts' } });`,
    );

    expect(noManualExportEntries.check?.(config, root, boundaryContext())).toContain('apiContracts');
  });

  it('checks only manifest-declared Pi entry modules for thinness', () => {
    writeManifest({ pi: { extensions: ['./dist/extensions/pi.mjs'] } });
    const entry = write('src/extensions/pi.ts', 'export class RuntimeState {}');
    const helper = write('src/services/helper.ts', 'export class Helper {}');

    expect(thinPiAdapter.check?.(entry, root, boundaryContext())).toContain('too broad');
    fs.writeFileSync(entry, 'export function activate(): void {}', 'utf8');
    expect(thinPiAdapter.check?.(entry, root, boundaryContext())).toBeNull();
    expect(thinPiAdapter.check?.(helper, root, boundaryContext())).toBeNull();
    expect(thinPiAdapter.check?.(path.join(root, 'src/extensions/missing.ts'), root, boundaryContext())).toBeNull();
  });

  it('rejects oversized or tool-owning Pi entries', () => {
    writeManifest({ pi: { extensions: ['./dist/extensions/pi.mjs'] } });
    const oversized = write('src/extensions/pi.ts', Array.from({ length: 81 }, () => '// line').join('\n'));
    expect(thinPiAdapter.check?.(oversized, root, boundaryContext())).toContain('too broad');

    const toolOwning = write('src/extensions/pi.ts', 'pi.registerTool({ name: "run" });');
    expect(thinPiAdapter.check?.(toolOwning, root, boundaryContext())).toContain('too broad');
  });

  it('reserves raw Pi EventBus access for the exact extension runner host discovery adapter', () => {
    writeManifest({ name: '@agimon-ai/po-core' });
    const raw = write('src/extensions/pi.ts', "pi.events.emit('ready', {});");
    const safe = write('src/services/events.ts', 'protocol.emitReady();');
    const hiddenRaw = write('src/schemas/askUser.ts', "events.on('ready', handler);");
    const aliasedRaw = write('src/services/aliased.ts', 'const bus = pi.events; bus?.on("ready", handler);');
    const destructuredRaw = write(
      'src/services/destructured.ts',
      `const { events: first } = pi; let second; second = first; second.emit('ready', payload);`,
    );
    const indexedRaw = write('src/services/indexed.ts', `pi['events'].on('ready', handler);`);
    const forwardedRaw = write(
      'src/services/forwarded.ts',
      `function bridge(bus: unknown) { bus['on']('ready', handler); } bridge(pi.events);`,
    );
    const typedRaw = write(
      'src/services/typed.ts',
      [
        `import type { EventBusLike } from '@agimon-ai/po-core/protocol';`,
        `export function bridge(bus: EventBusLike) { bus.emit('ready', payload); }`,
      ].join('\n'),
    );
    const host = write(
      'src/controllers/extensionRunnerHost.ts',
      [
        `export const PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL = 'po:extension-runner:host:v1:query';`,
        `pi.events.on(PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL, handler);`,
      ].join('\n'),
    );

    expect(noRawPiEvents.check?.(raw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(safe, root, boundaryContext())).toBeNull();
    expect(noRawPiEvents.check?.(hiddenRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(aliasedRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(destructuredRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(indexedRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(forwardedRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    expect(noRawPiEvents.check?.(typedRaw, root, boundaryContext())).toContain('Raw Pi EventBus access');
    fs.writeFileSync(
      host,
      [
        `export const PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL = 'po:extension-runner:host:v1:query';`,
        'pi.events.on(PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL, handler); pi.events.emit("po:other", payload);',
      ].join('\n'),
      'utf8',
    );
    expect(noRawPiEvents.check?.(host, root, boundaryContext())).toContain('Raw Pi EventBus access');
    fs.writeFileSync(
      host,
      [
        `export const PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL = 'po:extension-runner:host:v1:query';`,
        'pi.events.on(PO_EXTENSION_RUNNER_HOST_QUERY_CHANNEL, handler);',
      ].join('\n'),
      'utf8',
    );
    expect(noRawPiEvents.check?.(host, root, boundaryContext())).toBeNull();
    expect(noRawPiEvents.check?.(path.join(root, 'missing.ts'), root, boundaryContext())).toBeNull();
  });

  it('recognizes only the core-owned direct AgentHarness event boundary', () => {
    writeManifest({ name: '@agimon-ai/po-core' });
    const native = write('src/server/directHarnessRuntime.ts', "harness.events.on('run_start', handler);");
    const wrongPath = write('src/controllers/runtime.ts', "harness.events.on('run_start', handler);");

    expect(noRawPiEvents.check?.(native, root, boundaryContext())).toBeNull();
    expect(noRawPiEvents.check?.(wrongPath, root, boundaryContext())).toContain('Raw Pi EventBus access');

    fs.writeFileSync(native, "pi.events.on('run_start', handler);", 'utf8');
    expect(noRawPiEvents.check?.(native, root, boundaryContext())).toContain('Raw Pi EventBus access');

    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-host' }), 'utf8');
    fs.writeFileSync(native, "harness.events.on('run_start', handler);", 'utf8');
    expect(noRawPiEvents.check?.(native, root, boundaryContext())).toContain('Raw Pi EventBus access');
  });

  it('rejects same-runner protocol runtimes and legacy host/client helpers while preserving types and schemas', () => {
    writeManifest({ name: '@agimon-ai/po-ui' });
    const runtime = write(
      'src/controllers/runtime.ts',
      [
        `import { createProtocolRuntime as createRuntime } from '@agimon-ai/po-core/protocol';`,
        `import { PoFooterStatusRegistry } from '@agimon-ai/po-core/footer';`,
        `createRuntime(options);`,
        `new PoFooterStatusRegistry();`,
      ].join('\n'),
    );
    const typeOnly = write(
      'src/types/runtime.ts',
      `import type { ProtocolRuntime } from '@agimon-ai/po-core/protocol';`,
    );
    const schema = write(
      'src/schemas/leader.ts',
      `import { createPoLeaderContribution } from '@agimon-ai/po-core/leader';`,
    );
    const reexportedLegacyHelper = write(
      'src/controllers/leader.ts',
      `import { registerPoLeaderContribution } from '@agimon-ai/po-ui/leader';`,
    );
    const namespaceLegacyHelper = write(
      'src/controllers/narration.ts',
      [
        `import * as narration from '@agimon-ai/po-voice/narration';`,
        `narration?.createNarrationRequester(options);`,
      ].join('\n'),
    );
    const defaultProtocolRuntime = write(
      'src/controllers/defaultRuntime.ts',
      `import runtime from '@agimon-ai/po-core/protocol';`,
    );
    const legacyReexport = write(
      'src/exports/legacy.ts',
      `export { registerPoHelpContribution } from '@agimon-ai/po-core/help';`,
    );
    const runnerCatalog = write(
      'src/controllers/catalog.ts',
      [
        `import { createModeCatalogClient } from '@agimon-ai/po-core/mode-client';`,
        `import { registerModeOwner } from '@agimon-ai/po-core/mode-owner';`,
        `createModeCatalogClient(injectedCatalog);`,
        `registerModeOwner(injectedCatalog, definition);`,
      ].join('\n'),
    );
    const futureProtocolRuntime = write(
      'src/controllers/futureRuntime.ts',
      `import { createFutureTransport } from '@agimon-ai/po-core/protocol';`,
    );

    const result = noSameRunnerProtocol.check?.(runtime, root, boundaryContext());
    expect(result).toContain('createProtocolRuntime');
    expect(result).toContain('PoFooterStatusRegistry');
    expect(noSameRunnerProtocol.check?.(typeOnly, root, boundaryContext())).toBeNull();
    expect(noSameRunnerProtocol.check?.(schema, root, boundaryContext())).toBeNull();
    expect(noSameRunnerProtocol.check?.(reexportedLegacyHelper, root, boundaryContext())).toContain(
      'registerPoLeaderContribution',
    );
    expect(noSameRunnerProtocol.check?.(namespaceLegacyHelper, root, boundaryContext())).toContain(
      'createNarrationRequester',
    );
    expect(noSameRunnerProtocol.check?.(defaultProtocolRuntime, root, boundaryContext())).toContain('protocol default');
    expect(noSameRunnerProtocol.check?.(legacyReexport, root, boundaryContext())).toContain(
      'registerPoHelpContribution',
    );
    expect(noSameRunnerProtocol.check?.(runnerCatalog, root, boundaryContext())).toBeNull();
    expect(noSameRunnerProtocol.check?.(futureProtocolRuntime, root, boundaryContext())).toContain(
      'createFutureTransport',
    );

    writeManifest({ name: '@agimon-ai/po-core' });
    const legacyContractRuntime = write(
      'src/schemas/help.ts',
      [
        `import { createProtocolRuntime } from './protocol.ts';`,
        `export function providePoHelpHost() { return createProtocolRuntime(options); }`,
      ].join('\n'),
    );
    const pureContractSchema = write(
      'src/schemas/mcpStatus.ts',
      `export const McpStatusSchema = Type.Object({ status: Type.String() });`,
    );
    const pureRunnerFacade = write(
      'src/schemas/modeClient.ts',
      `export function createModeCatalogClient(catalog: ModeCatalogService) { return catalog.snapshot(); }`,
    );
    expect(noSameRunnerProtocol.check?.(legacyContractRuntime, root, boundaryContext())).toContain('providePoHelpHost');
    expect(noSameRunnerProtocol.check?.(legacyContractRuntime, root, boundaryContext())).toContain(
      'createProtocolRuntime',
    );
    expect(noSameRunnerProtocol.check?.(pureContractSchema, root, boundaryContext())).toBeNull();
    expect(noSameRunnerProtocol.check?.(pureRunnerFacade, root, boundaryContext())).toBeNull();
  });

  it('rejects live global registries but permits exact reload handoffs, bootstrap claims, and host globals', () => {
    writeManifest({ name: '@agimon-ai/po-loop' });
    const registry = write(
      'src/services/launcher.ts',
      `const key = Symbol.for('po/live');\nconst root = globalThis as Record<PropertyKey, unknown>;\nroot[key] = {};`,
    );
    const hostGlobal = write('src/services/id.ts', 'export const id = globalThis.crypto.randomUUID();');
    expect(noLiveGlobalRegistry.check?.(registry, root, boundaryContext())).toContain('process-global registry');
    expect(noLiveGlobalRegistry.check?.(hostGlobal, root, boundaryContext())).toBeNull();

    const scopes = write(
      'src/services/scopes.ts',
      `interface Mounts { global?: object }
const mounts = { global: {} }; export const selected = mounts.global;`,
    );
    expect(noLiveGlobalRegistry.check?.(scopes, root, boundaryContext())).toBeNull();

    const nodeGlobal = write('src/services/nodeGlobal.ts', `const root = global; root[Symbol.for('po/live')] = {};`);
    expect(noLiveGlobalRegistry.check?.(nodeGlobal, root, boundaryContext())).toContain('process-global registry');

    // The cockpit plugin's browser half is not process-global state: globalThis
    // in a page is the window, and in a worker the worker scope.
    const browserGlobal = write(
      'src/extensions/sessions/(frontend)/tab/_lib/recorder.ts',
      `const key = Symbol.for('po/live');\nconst root = globalThis as Record<PropertyKey, unknown>;\nroot[key] = new globalThis.AudioContext();`,
    );
    expect(noLiveGlobalRegistry.check?.(browserGlobal, root, boundaryContext())).toBeNull();
    // The native half runs in the app, which has no process registry either.
    const nativeGlobal = write(
      'src/extensions/sessions/(frontend)/tab/_lib/recorder.native.ts',
      `const key = Symbol.for('po/live');\nconst root = globalThis as Record<PropertyKey, unknown>;\nroot[key] = {};`,
    );
    expect(noLiveGlobalRegistry.check?.(nativeGlobal, root, boundaryContext())).toBeNull();
    // Delete with the folder: src/web is the browser half still waiting to move
    // into the routed tree.
    const legacyBrowserGlobal = write(
      'src/web/api/recorder.ts',
      `const key = Symbol.for('po/live');\nconst root = globalThis as Record<PropertyKey, unknown>;\nroot[key] = new globalThis.AudioContext();`,
    );
    expect(noLiveGlobalRegistry.check?.(legacyBrowserGlobal, root, boundaryContext())).toBeNull();
    writeManifest({ name: '@agimon-ai/po-voice' });
    const voiceReloadHandoff = write(
      'src/services/voiceReloadHandoff/index.ts',
      [
        `const VOICE_RELOAD_HANDOFF_TTL_MS = 30_000;`,
        `const key = Symbol.for('po/voice/reload');`,
        `const state = globalThis as Record<PropertyKey, unknown>;`,
        `const record = { expiresAt: now + VOICE_RELOAD_HANDOFF_TTL_MS, hostGeneration };`,
        `if (record.expiresAt <= now) records.delete(key);`,
      ].join('\n'),
    );
    const liveVoiceRegistry = write(
      'src/services/voiceTools/index.ts',
      `const key = Symbol.for('po/voice/live');\nconst state = globalThis as Record<PropertyKey, unknown>;`,
    );
    expect(noLiveGlobalRegistry.check?.(voiceReloadHandoff, root, boundaryContext())).toBeNull();
    expect(noLiveGlobalRegistry.check?.(liveVoiceRegistry, root, boundaryContext())).toContain(
      'process-global registry',
    );
    // The same fenced handoff is the only Symbol.for an Effect plugin package may keep.
    writeManifest({ name: '@agimon-ai/po-voice', poServer: {} });
    expect(effectPluginBoundary.check?.(voiceReloadHandoff, root, boundaryContext())).toBeNull();
    expect(effectPluginBoundary.check?.(liveVoiceRegistry, root, boundaryContext())).toContain('Symbol.for global');

    writeManifest({ name: '@agimon-ai/po-domain' });
    const reloadHandoff = write(
      'src/models/domainSwitchHandoff.ts',
      [
        `const DOMAIN_SWITCH_HANDOFF_TTL_MS = 30_000;`,
        `const key = Symbol.for('po/reload');`,
        `const state = globalThis as Record<PropertyKey, unknown>;`,
        `const record = { expiresAt: now + DOMAIN_SWITCH_HANDOFF_TTL_MS, ownerGeneration };`,
        `if (record.expiresAt <= now) records.delete(key);`,
      ].join('\n'),
    );
    expect(noLiveGlobalRegistry.check?.(reloadHandoff, root, boundaryContext())).toBeNull();

    writeManifest({ name: '@agimon-ai/po-cli' });
    const bootstrap = write(
      'src/models/bootstrapClaim.ts',
      [
        `const key = Symbol.for('po/bootstrap');`,
        `const claim = Symbol();`,
        `Reflect.set(globalThis, key, claim);`,
        `if (Reflect.get(globalThis, key) === claim) Reflect.deleteProperty(globalThis, key);`,
      ].join('\n'),
    );
    expect(noLiveGlobalRegistry.check?.(bootstrap, root, boundaryContext())).toBeNull();

    fs.writeFileSync(bootstrap, `const key = Symbol.for('po/bootstrap');\nReflect.set(globalThis, key, new Map());`);
    expect(noLiveGlobalRegistry.check?.(bootstrap, root, boundaryContext())).toContain('no longer proves its required');
  });

  it('centralizes Po protocol channel literals', () => {
    const literal = write('src/services/events.ts', "export const channel = 'po:run:start';");
    const nonSource = write('src/services/events.json', '"po:run:start"');
    const contract = write('po-core/src/protocol.ts', "export const channel = 'po:run:start';");

    expect(noProtocolChannelLiterals.check?.(literal, root, boundaryContext())).toContain('po-core');
    expect(noProtocolChannelLiterals.check?.(nonSource, root, boundaryContext())).toBeNull();
    expect(noProtocolChannelLiterals.check?.(contract, root, boundaryContext())).toBeNull();
    expect(
      noProtocolChannelLiterals.check?.(write('src/services/safe.ts', "const channel = 'app:ready';"), root),
    ).toBeNull();
    expect(
      noProtocolChannelLiterals.check?.(write('src/services/uri.ts', "const uri = 'po://session/a/skills/b';"), root),
    ).toBeNull();
  });

  it('requires external event subscriptions to be disposed on shutdown', () => {
    const unretained = write('src/extensions/pi.ts', "pi.events.on('message', handler);");
    expect(disposeExternalSubscriptions.check?.(unretained, root, boundaryContext())).toContain(
      'Retain the external subscription disposer',
    );

    const retained = write(
      'src/extensions/pi.ts',
      [
        "const disposeMessage = pi.events.on('message', handler);",
        "pi.on('session_shutdown', () => disposeMessage());",
      ].join('\n'),
    );
    expect(disposeExternalSubscriptions.check?.(retained, root, boundaryContext())).toBeNull();

    const assignedAfterDeclaration = write(
      'src/extensions/host.ts',
      [
        'let disposeQuery = (): void => undefined;',
        "disposeQuery = pi.events.on('query', handler);",
        "pi.on('session_shutdown', () => disposeQuery());",
      ].join('\n'),
    );
    expect(disposeExternalSubscriptions.check?.(assignedAfterDeclaration, root, boundaryContext())).toBeNull();
    expect(disposeExternalSubscriptions.check?.(write('src/services/safe.ts', 'run();'), root)).toBeNull();
  });

  it('recognizes retained direct-harness subscriptions disposed by the native runtime', () => {
    writeManifest({ name: '@agimon-ai/po-core' });
    const native = write(
      'src/server/directHarnessRuntime.ts',
      [
        'const unsubscribe = EVENT_TYPES.map((type) => harness.events.on(type, handler));',
        'const dispose = async (): Promise<void> => {',
        '  for (const unsubscribeEvent of unsubscribe) unsubscribeEvent();',
        '};',
        'dispose();',
      ].join('\n'),
    );
    expect(disposeExternalSubscriptions.check?.(native, root, boundaryContext())).toBeNull();

    fs.writeFileSync(native, "harness.events.on('run_start', handler);", 'utf8');
    expect(disposeExternalSubscriptions.check?.(native, root, boundaryContext())).toContain(
      'Retain the external subscription disposer',
    );

    fs.writeFileSync(
      native,
      ["const unsubscribe = harness.events.on('run_start', handler);", 'const dispose = async () => {};'].join('\n'),
      'utf8',
    );
    expect(disposeExternalSubscriptions.check?.(native, root, boundaryContext())).toContain(
      'Retain the external subscription disposer',
    );
  });

  it('rejects foreign tool-call mutation while allowing semantic policy', () => {
    const assignment = write(
      'src/extensions/assignment.ts',
      "pi.on('tool_call', (event) => { event.input = { rewritten: true }; });",
    );
    const objectMutation = write(
      'src/extensions/objectMutation.ts',
      "pi.on('tool_call', (input) => { Object.assign(input, { rewritten: true }); });",
    );
    const semanticPolicy = write(
      'src/extensions/semanticPolicy.ts',
      'registerSubagentPolicy({ allow: ["research"] });',
    );

    expect(providerOwnedPolicy.check?.(assignment, root, boundaryContext())).toContain('Do not mutate');
    expect(providerOwnedPolicy.check?.(objectMutation, root, boundaryContext())).toContain('Do not mutate');
    expect(providerOwnedPolicy.check?.(semanticPolicy, root, boundaryContext())).toBeNull();
    expect(providerOwnedPolicy.check?.(path.join(root, 'missing.ts'), root, boundaryContext())).toBeNull();
  });

  it('does not exempt the retired hook provider from foreign tool policy', () => {
    writeManifest({ name: '@agimon-ai/po-hook' });
    const dispatcher = write(
      'src/services/hookDispatch/index.ts',
      "if (event.type === 'tool_call') Object.assign(event.input, patch);",
    );
    const consumer = write(
      'src/services/consumer/index.ts',
      "if (event.type === 'tool_call') Object.assign(event.input, patch);",
    );
    expect(providerOwnedPolicy.check?.(dispatcher, root, boundaryContext())).toContain('Do not mutate');
    expect(providerOwnedPolicy.check?.(consumer, root, boundaryContext())).toContain('Do not mutate');
    const regression = write(
      'tests/dispatch.test.ts',
      "if (event.type === 'tool_call') Object.assign(event.input, patch);",
    );
    expect(providerOwnedPolicy.check?.(regression, root, boundaryContext())).toBeNull();
    writeManifest({ name: '@agimon-ai/po-example' });
    expect(providerOwnedPolicy.check?.(dispatcher, root, boundaryContext())).toContain('Do not mutate');
  });

  it('rejects direct setActiveTools calls outside the tool-surface owner', () => {
    writeManifest({ name: '@agimon-ai/po-plan' });
    const direct = write('src/services/planMode.ts', 'pi.setActiveTools([...names]);');
    const restriction = write(
      'src/services/planRestriction.ts',
      'toolSurface.register({ source: PLAN_LEADER_SOURCE, restrict });',
    );

    expect(noDirectToolActivation.check?.(direct, root, boundaryContext())).toContain('PO_TOOL_SURFACE_SERVICE');
    expect(noDirectToolActivation.check?.(restriction, root, boundaryContext())).toBeNull();
  });

  it('allows the contracts package arbiter and its fake host to drive the setter', () => {
    writeManifest({ name: '@agimon-ai/po-core' });
    const arbiter = write('src/services/toolSurface/index.ts', 'options.setActiveTools(next);');
    const fakeHost = write('src/controllers/piTestHost.ts', 'host.setActiveTools(names);');
    const other = write('src/services/other.ts', 'pi.setActiveTools(names);');

    expect(noDirectToolActivation.check?.(arbiter, root, boundaryContext())).toBeNull();
    expect(noDirectToolActivation.check?.(fakeHost, root, boundaryContext())).toBeNull();
    expect(noDirectToolActivation.check?.(other, root, boundaryContext())).toContain('setActiveTools');
  });

  it('allows only the direct harness lane to set tools in the native host runtime', () => {
    writeManifest({ name: '@agimon-ai/po-core' });
    const native = write('src/server/directHarnessRuntime.ts', 'lane.setActiveTools(names);');
    const wrongPath = write('src/controllers/toolRuntime.ts', 'lane.setActiveTools(names);');

    expect(noDirectToolActivation.check?.(native, root, boundaryContext())).toBeNull();
    expect(noDirectToolActivation.check?.(wrongPath, root, boundaryContext())).toContain('setActiveTools');

    fs.writeFileSync(native, 'host.setActiveTools(names);', 'utf8');
    expect(noDirectToolActivation.check?.(native, root, boundaryContext())).toContain('setActiveTools');

    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-host' }), 'utf8');
    fs.writeFileSync(native, 'lane.setActiveTools(names);', 'utf8');
    expect(noDirectToolActivation.check?.(native, root, boundaryContext())).toContain('setActiveTools');
  });
});
