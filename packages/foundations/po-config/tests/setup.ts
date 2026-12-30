import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_ENTRY_TYPE, PO_CONFIG_TRANSITION_ENTRY_TYPE } from '@agimon-ai/po-core/contextProjection';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acknowledgePoConfigTransition,
  createPoConfigContextAsync,
  createHarnessSessionAsync,
  PO_CONFIG_SERVICE,
  PO_VOICE_TTS_ENGINES,
  type PoConfigPendingSelection,
  type PoConfigSelection,
  disposeHarnessStateAsync,
  FILE_ONLY_STATE_FIELDS,
  globalPoConfigPath,
  HARNESS_STATE_KEYS,
  HARNESS_STATE_POINTER,
  harnessRoot,
  readPoConfig,
  readPoConfigLenient,
  readPoConfigLayers,
  loadHarnessStateAsync,
  mergePoConfigs,
  parsePoConfig,
  projectHarnessEnvironment,
  createPoConfigService,
  PO_CONFIG_CONTRACT,
  readHarnessState,
  repositoryPoConfigPath,
  refreshPoConfigSettings,
  replacePoConfigContext,
  requireHarnessPaths,
  requireHarnessRoot,
  resolvePlanningPlansDirectory,
  resolveVoiceConfig,
  restoreHarnessStateSnapshotAsync,
  snapshotHarnessStateAsync,
  updateHarnessStateAsync,
} from '../src/exports';
import { PoConfigService } from '../src/services/poConfigService';
import { createNativePoConfigContext } from '../src/services/sessionConfig';

const io = createNodePlatform().env(process.cwd());
const host = { pid: process.pid, temporaryDirectory: os.tmpdir() };
const createHarnessSession = (
  state: Parameters<typeof createHarnessSessionAsync>[1],
  options: Parameters<typeof createHarnessSessionAsync>[2],
) => createHarnessSessionAsync(io, state, options, BACKGROUND_CONTEXT, path, host);
const loadHarnessState = (environment: NodeJS.ProcessEnv) =>
  loadHarnessStateAsync(io, environment, BACKGROUND_CONTEXT, undefined, path, host);
const updateHarnessState = (patch: Parameters<typeof updateHarnessStateAsync>[1], environment: NodeJS.ProcessEnv) =>
  updateHarnessStateAsync(io, patch, environment, BACKGROUND_CONTEXT, path, host);
const loadPoConfig = (repo: string, homeDirectory: string, environment: NodeJS.ProcessEnv = {}) =>
  readPoConfig(io, repo, BACKGROUND_CONTEXT, { homeDirectory, environment, path });
const loadPoConfigLenient = (repo: string, homeDirectory: string, environment: NodeJS.ProcessEnv = {}) =>
  readPoConfigLenient(io, repo, BACKGROUND_CONTEXT, { homeDirectory, environment, path });
const loadPoConfigLayers = (repo: string, homeDirectory: string, environment: NodeJS.ProcessEnv = {}) =>
  readPoConfigLayers(io, repo, BACKGROUND_CONTEXT, { homeDirectory, environment, path });
const roots: string[] = [];
const ACTIVE_COMPOSITION_FINGERPRINT = 'a'.repeat(64);
const TARGET_COMPOSITION_FINGERPRINT = 'b'.repeat(64);

async function temporaryRoot(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}
async function write(filePath: string, content: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}
beforeEach(() => {
  // Whatever Po session runs these tests exports its own harness state; a case must see only what it
  // sets up, never that session's root, layers or state file. `unstubAllEnvs` puts them back after.
  for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) vi.stubEnv(key, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function configContext(repoRoot: string, selection?: PoConfigSelection, pendingSelection?: PoConfigPendingSelection) {
  const entries = [
    ...(selection
      ? [
          {
            type: 'custom',
            customType: PO_CONFIG_ENTRY_TYPE,
            data: selection,
            id: 'entry-1',
            parentId: null,
            timestamp: new Date(0).toISOString(),
          },
        ]
      : []),
    ...(pendingSelection
      ? [
          {
            type: 'custom',
            customType: PO_CONFIG_TRANSITION_ENTRY_TYPE,
            data: pendingSelection,
            id: 'entry-2',
            parentId: null,
            timestamp: new Date(1).toISOString(),
          },
        ]
      : []),
  ] as never[];
  return createPoConfigContextAsync(
    {
      cwd: repoRoot,
      sessionManager: {
        getBranch: () => entries,
        getSessionId: () => 'session-1',
      } as unknown as ExtensionContext['sessionManager'],
    },
    io,
    BACKGROUND_CONTEXT,
    { environment: process.env, homeDirectory: os.homedir() },
    path,
  );
}

describe('Po configuration', () => {
  it('uses native snapshots and awaits durable transition acknowledgement before loading config', async () => {
    const repo = await temporaryRoot('native-config-');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_COMPOSITION_FINGERPRINT', TARGET_COMPOSITION_FINGERPRINT);
    const transition = {
      version: 1,
      operationId: 'native-transition',
      active: { version: 1, preset: 'minimal', domains: [], compositionFingerprint: ACTIVE_COMPOSITION_FINGERPRINT },
      target: {
        version: 1,
        preset: 'copilot',
        domains: ['default'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      },
      strategy: 'process-relaunch',
      phase: 'pending',
    };
    let finish: (() => void) | undefined;
    const appendCustomEntry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const customSnapshot = vi.fn(async (customType: string) => ({
      available: true,
      entry: customType === PO_CONFIG_TRANSITION_ENTRY_TYPE ? { customType, data: transition } : undefined,
    }));
    const entriesNewestFirst = vi.fn(() => {
      throw new Error('History read');
    });
    let complete = false;
    const initialized = createNativePoConfigContext(
      {
        cwd: repo,
        sessionId: 'native-config',
        // The session's admitted environment carries the harness pointer; here, the stubbed process one.
        environment: process.env,
        session: { customSnapshot, entriesNewestFirst, appendCustomEntry },
      } as unknown as PoHeadlessExecutionContext,
      createNodePlatform().env(repo),
      undefined,
      path,
    ).then((result) => {
      complete = true;
      return result;
    });
    await vi.waitFor(() => expect(appendCustomEntry).toHaveBeenCalledOnce());
    expect(complete).toBe(false);
    expect(entriesNewestFirst).not.toHaveBeenCalled();
    expect(customSnapshot).toHaveBeenCalledWith(
      PO_CONFIG_ENTRY_TYPE,
      expect.objectContaining({ accepts: expect.any(Function) }),
    );
    expect(customSnapshot).toHaveBeenCalledWith(
      PO_CONFIG_TRANSITION_ENTRY_TYPE,
      expect.objectContaining({ accepts: expect.any(Function) }),
    );
    expect(appendCustomEntry).toHaveBeenCalledWith(PO_CONFIG_TRANSITION_ENTRY_TYPE, {
      ...transition,
      phase: 'applied',
    });
    finish?.();
    expect(await initialized).toMatchObject({
      requiresRelaunch: false,
      pendingSelection: undefined,
      harness: { preset: 'copilot' },
    });
  });

  it('leaves a foreign native branch transition pending and propagates journal failure', async () => {
    const repo = await temporaryRoot('native-config-stale-');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_COMPOSITION_FINGERPRINT', TARGET_COMPOSITION_FINGERPRINT);
    let transition: PoConfigPendingSelection = {
      version: 1,
      operationId: 'stale',
      active: { version: 1, preset: 'copilot', domains: ['default'] },
      target: { version: 1, preset: 'minimal', domains: [], compositionFingerprint: ACTIVE_COMPOSITION_FINGERPRINT },
      strategy: 'process-relaunch',
      phase: 'pending',
    };
    const appendCustomEntry = vi.fn(async () => {
      throw new Error('journal unavailable');
    });
    const execution = {
      cwd: repo,
      sessionId: 'native-stale',
      environment: process.env,
      session: {
        async customSnapshot(customType: string) {
          return {
            available: true,
            entry: customType === PO_CONFIG_TRANSITION_ENTRY_TYPE ? { customType, data: transition } : undefined,
          };
        },
        appendCustomEntry,
      },
    } as unknown as PoHeadlessExecutionContext;
    expect(await createNativePoConfigContext(execution, createNodePlatform().env(repo), undefined, path)).toMatchObject(
      {
        requiresRelaunch: true,
        pendingSelection: transition,
      },
    );
    expect(appendCustomEntry).not.toHaveBeenCalled();
    transition = {
      ...transition,
      target: {
        version: 1,
        preset: 'copilot',
        domains: ['default'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      },
    };
    await expect(
      createNativePoConfigContext(execution, createNodePlatform().env(repo), undefined, path),
    ).rejects.toThrow('journal unavailable');
  });
  it('round-trips the complete harness process boundary', () => {
    const environment: NodeJS.ProcessEnv = {};
    const state = {
      root: '/repo',
      preset: 'dev',
      temporaryDirectory: '/tmp/po',
      domains: ['development'],
      layers: ['guardrails'],
      profile: 'builder',
      profileEnvironment: { MODE: 'strict' },
      skillDirectories: ['/skills'],
      agentDirectories: ['/agents'],
      additionalDirectories: ['/shared'],
      childExtensions: ['/child.ts'],
      pluginDirectories: ['/plugin'],
      mcpConfigPath: '/tmp/mcp.json',
      personaFile: '/tmp/persona.md',
      agents: false,
      mcp: true,
      allowProtectedWrites: false,
    };
    projectHarnessEnvironment(state, environment, path);

    // Everything except the documents only the file carries, which every
    // spawned process and every hook would otherwise copy in its environment.
    expect(readHarnessState(environment, undefined, path)).toEqual({ ...state, profileEnvironment: {} });
    expect(FILE_ONLY_STATE_FIELDS).toEqual(
      new Set(['profileEnvironment', 'mcpProjection', 'packageAttribution', 'profileIdentity', 'profileVoice']),
    );

    projectHarnessEnvironment({ personaFile: undefined, profile: undefined }, environment, path);
    expect(environment).not.toHaveProperty(HARNESS_STATE_KEYS.personaFile);
    expect(environment).not.toHaveProperty(HARNESS_STATE_KEYS.profile);
  });

  it('carries the fields the environment no longer publishes through the file', async () => {
    const directory = await temporaryRoot('po-state-');
    const environment: NodeJS.ProcessEnv = {};
    const state = {
      ...readHarnessState({}, undefined, path),
      root: '/repo',
      profileEnvironment: { MODE: 'strict' },
      packageAttribution: { '@agimon-ai/po-team': { kind: 'preset' as const, name: 'copilot', layer: 'team' } },
      mcpProjection: {
        version: 1 as const,
        enabled: false,
        fingerprint: 'disabled-test',
        repoRoot: '/repo',
        stagingDirectory: directory,
        sources: [],
      },
    };

    const filePath = await createHarnessSession(state, { directory, environment });

    expect(environment[HARNESS_STATE_POINTER]).toBe(filePath);
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    expect((await loadHarnessState(environment)).state).toEqual(state);
  });

  it('carries persona identity and voice through the file and never the environment', async () => {
    const directory = await temporaryRoot('po-state-identity-');
    const environment: NodeJS.ProcessEnv = {};
    const state = {
      ...readHarnessState({}, undefined, path),
      root: '/repo',
      profile: 'rhea',
      profileIdentity: { name: 'Rhea', icon: 'data:image/png;base64,AAAA' },
      profileVoice: { voice: 'Karen', rate: 175 },
    };

    await createHarnessSession(state, { directory, environment });

    expect((await loadHarnessState(environment)).state).toEqual(state);
    expect(environment[HARNESS_STATE_KEYS.profile]).toBe('rhea');
    // The icon is a data URL: it must never land in front of an exec.
    expect(Object.values(environment)).not.toContain('data:image/png;base64,AAAA');
    expect(JSON.stringify(environment)).not.toContain('Karen');
  });

  it('restores an owned harness snapshot after a failed transition', async () => {
    const directory = await temporaryRoot('po-state-transaction-');
    const environment: NodeJS.ProcessEnv = {};
    const initial = {
      ...readHarnessState({}, undefined, path),
      root: '/repo',
      preset: 'copilot',
      domains: ['engineering'],
    };
    await createHarnessSession(initial, { directory, environment });
    const snapshot = await snapshotHarnessStateAsync(io, environment, BACKGROUND_CONTEXT, path, host);

    await updateHarnessState({ preset: 'minimal', domains: ['marketing'] }, environment);
    await restoreHarnessStateSnapshotAsync(io, snapshot, environment, BACKGROUND_CONTEXT, path, host);

    expect((await loadHarnessState(environment)).state).toMatchObject({ preset: 'copilot', domains: ['engineering'] });
    expect(environment[HARNESS_STATE_KEYS.preset]).toBe('copilot');
    expect(environment[HARNESS_STATE_KEYS.domains]).toBe('engineering');
  });

  it('acknowledges a pending reload only when the booted harness matches its target', () => {
    const entries: Array<{ type: 'custom'; customType: string; data: unknown }> = [
      {
        type: 'custom',
        customType: PO_CONFIG_TRANSITION_ENTRY_TYPE,
        data: {
          version: 1,
          operationId: 'reload-1',
          active: {
            version: 1,
            preset: 'copilot',
            domains: ['engineering'],
            compositionFingerprint: ACTIVE_COMPOSITION_FINGERPRINT,
          },
          target: {
            version: 1,
            preset: 'minimal',
            domains: ['engineering'],
            compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
          },
          strategy: 'pi-reload',
          phase: 'pending',
        },
      },
    ];
    const context = {
      sessionManager: { getBranch: () => entries, getSessionId: () => 'session-1' },
    } as unknown as ExtensionContext;
    const appended: unknown[] = [];
    const acknowledged = acknowledgePoConfigTransition(
      { appendEntry: (_type: string, data: unknown) => appended.push(data) },
      context,
      {
        ...readHarnessState({}, undefined, path),
        preset: 'minimal',
        domains: ['engineering'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      },
    );

    expect(acknowledged).toBe(true);
    expect(appended).toEqual([expect.objectContaining({ operationId: 'reload-1', phase: 'applied' })]);
  });

  it.each([
    ['missing', undefined],
    ['stale', ACTIVE_COMPOSITION_FINGERPRINT],
  ])('does not acknowledge a pending transition with a %s target fingerprint', (_name, targetFingerprint) => {
    const entries = [
      {
        type: 'custom',
        customType: PO_CONFIG_TRANSITION_ENTRY_TYPE,
        data: {
          version: 1,
          operationId: 'reload-unverified',
          active: { version: 1, preset: 'copilot', domains: ['engineering'] },
          target: {
            version: 1,
            preset: 'minimal',
            domains: ['engineering'],
            compositionFingerprint: targetFingerprint,
          },
          strategy: 'pi-reload',
          phase: 'pending',
        },
      },
    ];
    const context = {
      sessionManager: { getBranch: () => entries, getSessionId: () => 'session-1' },
    } as unknown as ExtensionContext;
    const appendEntry = vi.fn();

    expect(
      acknowledgePoConfigTransition({ appendEntry }, context, {
        ...readHarnessState({}, undefined, path),
        preset: 'minimal',
        domains: ['engineering'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      }),
    ).toBe(false);
    expect(appendEntry).not.toHaveBeenCalled();
  });

  it('hands a spawned process a file it owns, without claiming it here', async () => {
    const parentDirectory = await temporaryRoot('po-state-parent-');
    const childDirectory = await temporaryRoot('po-state-child-');
    const parentEnvironment: NodeJS.ProcessEnv = {};
    await createHarnessSession(
      { ...readHarnessState({}, undefined, path), root: '/repo', preset: 'dev' },
      {
        directory: parentDirectory,
        environment: parentEnvironment,
      },
    );

    // What a spawner writes for a detached child: its own directory, and an
    // owner the child claims on its first read.
    const childEnvironment: NodeJS.ProcessEnv = {};
    const childPath = await createHarnessSession(
      { ...readHarnessState({}, undefined, path), root: '/repo', preset: 'marketing' },
      {
        directory: childDirectory,
        environment: childEnvironment,
        unclaimed: true,
      },
    );

    expect(childEnvironment[HARNESS_STATE_POINTER]).toBe(childPath);
    expect(childEnvironment[HARNESS_STATE_POINTER]).not.toBe(parentEnvironment[HARNESS_STATE_POINTER]);

    // The child writes in place, because an unclaimed file is its own.
    await updateHarnessState({ domains: ['marketing'] }, childEnvironment);
    expect(childEnvironment[HARNESS_STATE_POINTER]).toBe(childPath);
    expect(JSON.parse(await fs.readFile(childPath, 'utf8')).state.domains).toEqual(['marketing']);

    // And the parent's own state is untouched by any of it.
    expect((await loadHarnessState(parentEnvironment)).state.preset).toBe('dev');
  });

  it('copies on write rather than rewriting a file another process owns', async () => {
    const directory = await temporaryRoot('po-state-owner-');
    const filePath = path.join(directory, 'harness-state.json');
    const environment: NodeJS.ProcessEnv = { [HARNESS_STATE_POINTER]: filePath };
    await write(
      filePath,
      JSON.stringify({
        version: 1,
        owner: { pid: process.pid + 1, startedAt: '2026-01-01T00:00:00.000Z' },
        state: { ...readHarnessState({}, undefined, path), root: '/parent' },
      }),
    );

    await updateHarnessState({ preset: 'dev' }, environment);

    expect(environment[HARNESS_STATE_POINTER]).not.toBe(filePath);
    expect(JSON.parse(await fs.readFile(filePath, 'utf8')).state.preset).not.toBe('dev');
    await disposeHarnessStateAsync(io, environment, BACKGROUND_CONTEXT, path, host);
  });

  it('degrades malformed optional harness metadata without leaking state', () => {
    expect(
      readHarnessState(
        {
          PO_PROFILE_ENV: '{bad',
          PO_CHILD_EXTENSIONS: '{bad',
          PO_PLUGIN_HOOKS: '{bad',
        },
        undefined,
        path,
      ),
    ).toMatchObject({ profileEnvironment: {}, childExtensions: [] });
    expect(readHarnessState({ PO_PROFILE_ENV: '[]' }, undefined, path).profileEnvironment).toEqual({});
    expect(readHarnessState({ PO_PROFILE_ENV: '{"OK":"yes","NO":1}' }, undefined, path).profileEnvironment).toEqual({
      OK: 'yes',
    });
    expect(readHarnessState({ PO_CHILD_EXTENSIONS: '{}' }, undefined, path).childExtensions).toEqual([]);
  });

  it('falls back to the environment for a process nobody wrote a file for', async () => {
    vi.stubEnv(HARNESS_STATE_POINTER, '');
    vi.stubEnv(HARNESS_STATE_KEYS.root, '/repo');
    vi.stubEnv(HARNESS_STATE_KEYS.temporaryDirectory, '/tmp/po');
    vi.stubEnv(HARNESS_STATE_KEYS.domains, 'development');

    const state = (await loadHarnessState(process.env)).state;
    expect(state.domains).toEqual(['development']);
    expect(harnessRoot(state, process.cwd)).toBe('/repo');
    expect(requireHarnessPaths(state)).toEqual({ root: '/repo', temporaryDirectory: '/tmp/po' });
  });

  it('reports a change through the store rather than through the environment', async () => {
    const directory = await temporaryRoot('po-state-update-');
    const environment: NodeJS.ProcessEnv = {};
    await createHarnessSession(
      { ...readHarnessState({}, undefined, path), root: '/repo', temporaryDirectory: directory },
      {
        directory,
        environment,
      },
    );

    // The state a reader sees changes with the store, not with a stray
    // assignment: the environment is output, and nothing reads it back.
    environment[HARNESS_STATE_KEYS.preset] = 'ignored';
    expect((await updateHarnessState({ preset: 'marketing' }, environment)).preset).toBe('marketing');
    expect((await loadHarnessState(environment)).state.preset).toBe('marketing');
    expect(environment[HARNESS_STATE_KEYS.preset]).toBe('marketing');

    await disposeHarnessStateAsync(io, environment, BACKGROUND_CONTEXT, path, host);
  });

  it('degrades to the process directory when no root is known', () => {
    expect(harnessRoot({ root: undefined }, process.cwd)).toBe(process.cwd());
    expect(() => requireHarnessPaths({ root: undefined, temporaryDirectory: '/tmp' })).toThrow(HARNESS_STATE_KEYS.root);
  });

  it('asks only for the root when that is all the caller needs', () => {
    // The commands that read the repository never write to the run directory,
    // so a missing temporary directory must not stop them.
    expect(requireHarnessRoot({ root: '/repo' })).toBe('/repo');
    expect(() => requireHarnessRoot({ root: undefined })).toThrow(HARNESS_STATE_KEYS.root);
  });

  it('isolates branch selections in immutable Pi contexts', async () => {
    const repo = await temporaryRoot('po-context-');
    vi.stubEnv(HARNESS_STATE_POINTER, '');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_PROFILE', '');

    const selected = await configContext(repo, {
      version: 1,
      preset: 'dev',
      domains: ['development'],
      profile: 'builder',
    });
    const freshSession = await configContext(repo);

    expect(selected.harness).toMatchObject({ preset: 'copilot', domains: ['default'] });
    expect(selected.pendingSelection).toMatchObject({
      active: { preset: 'copilot', domains: ['default'] },
      target: { preset: 'dev', domains: ['development'], profile: 'builder' },
      strategy: 'process-relaunch',
      phase: 'pending',
    });
    expect(selected.requiresRelaunch).toBe(true);
    expect(Object.isFrozen(selected)).toBe(true);
    expect(Object.isFrozen(selected.harness.domains)).toBe(true);
    expect(freshSession.harness).toMatchObject({ preset: 'copilot', domains: ['default'] });
    expect(freshSession.harness.profile).toBeUndefined();
    expect(freshSession.requiresRelaunch).toBe(false);
  });
  it('treats a matching legacy selection as active', async () => {
    const repo = await temporaryRoot('po-context-matching-');
    vi.stubEnv(HARNESS_STATE_POINTER, '');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_PROFILE', '');

    const context = await configContext(repo, { version: 1, preset: 'copilot', domains: ['default'] });

    expect(context.harness.preset).toBe('copilot');
    expect(context.pendingSelection).toBeUndefined();
    expect(context.requiresRelaunch).toBe(false);
  });

  it('retains a matching pending transition until a fresh session explicitly acknowledges it', async () => {
    const repo = await temporaryRoot('po-context-pending-matched-');
    vi.stubEnv(HARNESS_STATE_POINTER, '');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_PROFILE', '');
    vi.stubEnv('PO_COMPOSITION_FINGERPRINT', TARGET_COMPOSITION_FINGERPRINT);
    const pendingSelection: PoConfigPendingSelection = {
      version: 1,
      operationId: 'operation-matched',
      active: {
        version: 1,
        preset: 'dev',
        domains: ['development'],
        compositionFingerprint: ACTIVE_COMPOSITION_FINGERPRINT,
      },
      target: {
        version: 1,
        preset: 'copilot',
        domains: ['default'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      },
      strategy: 'process-relaunch',
      phase: 'pending',
    };

    const context = await configContext(repo, undefined, pendingSelection);

    expect(context.harness.preset).toBe('copilot');
    expect(context.pendingSelection).toEqual(pendingSelection);
    expect(context.requiresRelaunch).toBe(false);
  });

  it('uses the latest versioned pending transition without changing the active harness', async () => {
    const repo = await temporaryRoot('po-context-pending-');
    vi.stubEnv(HARNESS_STATE_POINTER, '');
    vi.stubEnv('PO_ROOT', repo);
    vi.stubEnv('PO_PRESET', 'copilot');
    vi.stubEnv('PO_DOMAINS', 'default');
    vi.stubEnv('PO_COMPOSITION_FINGERPRINT', ACTIVE_COMPOSITION_FINGERPRINT);
    const pendingSelection: PoConfigPendingSelection = {
      version: 1,
      operationId: 'operation-1',
      active: {
        version: 1,
        preset: 'copilot',
        domains: ['default'],
        compositionFingerprint: ACTIVE_COMPOSITION_FINGERPRINT,
      },
      target: {
        version: 1,
        preset: 'dev',
        domains: ['development'],
        compositionFingerprint: TARGET_COMPOSITION_FINGERPRINT,
      },
      strategy: 'process-relaunch',
      phase: 'pending',
    };

    const context = await configContext(repo, undefined, pendingSelection);

    expect(context.harness.preset).toBe('copilot');
    expect(context.pendingSelection).toEqual(pendingSelection);
    expect(context.requiresRelaunch).toBe(true);
  });

  it('publishes config through owned scope bindings and replaces snapshots atomically', async () => {
    const repo = await temporaryRoot('po-context-binding-');
    vi.stubEnv('PO_ROOT', repo);
    const scopeA = await PoServerScope.open('session');
    const scopeB = await PoServerScope.open('session');
    const firstA = await configContext(repo, { version: 1, preset: 'dev', domains: ['development'] });
    const nextA = await configContext(repo, { version: 1, preset: 'minimal', domains: ['qa'] });
    const valueB = await configContext(repo, { version: 1, preset: 'marketing', domains: ['marketing'] });

    const withdrawA = await scopeA.bind(PO_CONFIG_CONTRACT, createPoConfigService(firstA, 'config-a'));
    await scopeB.bind(PO_CONFIG_CONTRACT, createPoConfigService(valueB, 'config-b'));

    const serviceA = scopeA.resolve(PO_CONFIG_CONTRACT);
    if (!serviceA) throw new Error('config A was not bound');
    expect(serviceA.generation).toBe('config-a');
    replacePoConfigContext(serviceA, nextA);
    expect(scopeA.resolve(PO_CONFIG_CONTRACT)?.getSnapshot()).toBe(nextA);
    expect(scopeB.resolve(PO_CONFIG_CONTRACT)?.getSnapshot()).toBe(valueB);

    await withdrawA();
    expect(scopeA.resolve(PO_CONFIG_CONTRACT)).toBeUndefined();
    expect(scopeB.resolve(PO_CONFIG_CONTRACT)?.getSnapshot()).toBe(valueB);
    await Promise.all([scopeA.dispose(), scopeB.dispose()]);
  });
  it('strictly parses voice adapters and resolves defaults', () => {
    const parsed = parsePoConfig(
      `voice:\n  engine: whisper-cpp\n  recorder:\n    device: none:2\n  adapters:\n    whisper-cpp:\n      binary: /bin/whisper-cli\n      model:\n        path: /models/base.bin\n`,
      '/config.yaml',
    );
    expect(parsed.voice).toMatchObject({
      engine: 'whisper-cpp',
      recorder: { device: 'none:2' },
      adapters: { 'whisper-cpp': { binary: '/bin/whisper-cli', model: { path: '/models/base.bin' } } },
    });
    expect(resolveVoiceConfig(parsed.voice!)).toMatchObject({ language: 'auto', recorder: { device: 'none:2' } });
  });
  it('parses and resolves global autonomous voice settings', () => {
    const parsed = parsePoConfig(
      `voice:
  autoCapture:
    model: openai/gpt-4.1-mini
    startPhrases:
      - Hey Po
      - begin now
    stopPhrases:
      - stop speaking
    utteranceIdleMs: 4500
    transcriptionTimeoutMs: 20000
    tts:
      engine: macos-say
      voice: Samantha
      rate: 190
`,
      '/global.yaml',
    );

    expect(PO_VOICE_TTS_ENGINES).toEqual(['macos-say']);
    expect(parsed.voice?.autoCapture).toEqual({
      model: 'openai/gpt-4.1-mini',
      startPhrases: ['Hey Po', 'begin now'],
      stopPhrases: ['stop speaking'],
      utteranceIdleMs: 4500,
      transcriptionTimeoutMs: 20000,
      tts: { engine: 'macos-say', voice: 'Samantha', rate: 190 },
    });
    expect(resolveVoiceConfig(parsed.voice!)).toMatchObject({
      autoCapture: {
        model: 'openai/gpt-4.1-mini',
        startPhrases: ['Hey Po', 'begin now'],
        stopPhrases: ['stop speaking'],
        utteranceIdleMs: 4500,
        transcriptionTimeoutMs: 20000,
        tts: { engine: 'macos-say', voice: 'Samantha', rate: 190 },
      },
    });

    const withoutPhrases = parsePoConfig(
      'voice:\n  autoCapture:\n    model: anthropic/claude-sonnet-4-5\n    tts:\n      engine: macos-say\n',
      '/global.yaml',
    );
    expect(resolveVoiceConfig(withoutPhrases.voice!).autoCapture).toMatchObject({
      startPhrases: [],
      stopPhrases: [],
      utteranceIdleMs: 3000,
      transcriptionTimeoutMs: 120_000,
    });
  });
  it('leaves the voice model unset so the fast tier can choose it', () => {
    const parsed = parsePoConfig('voice:\n  autoCapture:\n    tts:\n      engine: macos-say\n', '/global.yaml');
    expect(resolveVoiceConfig(parsed.voice!).autoCapture).not.toHaveProperty('model');
  });
  it.each([1500, 3000, 10_000])('accepts autonomous utterance idle bound %i', (utteranceIdleMs) => {
    const parsed = parsePoConfig(
      `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    utteranceIdleMs: ${utteranceIdleMs}\n    tts:\n      engine: macos-say\n`,
      '/config.yaml',
    );
    expect(resolveVoiceConfig(parsed.voice!).autoCapture?.utteranceIdleMs).toBe(utteranceIdleMs);
  });
  it('lets a profile shadow the spoken voice per field, but never the engine', () => {
    const parsed = parsePoConfig(
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      voice: Samantha\n      rate: 190\n',
      '/config.yaml',
    );

    expect(resolveVoiceConfig(parsed.voice!).autoCapture?.tts).toEqual({
      engine: 'macos-say',
      voice: 'Samantha',
      rate: 190,
    });
    expect(resolveVoiceConfig(parsed.voice!, { voice: 'Karen', rate: 175 }).autoCapture?.tts).toEqual({
      engine: 'macos-say',
      voice: 'Karen',
      rate: 175,
    });
    // Only rate declared: the voice from config.yaml still applies.
    expect(resolveVoiceConfig(parsed.voice!, { rate: 210 }).autoCapture?.tts).toEqual({
      engine: 'macos-say',
      voice: 'Samantha',
      rate: 210,
    });
    expect(resolveVoiceConfig(parsed.voice!, {}).autoCapture?.tts).toEqual({
      engine: 'macos-say',
      voice: 'Samantha',
      rate: 190,
    });
  });
  it.each([
    ['string', '"3000"'],
    ['fraction', '3000.5'],
    ['below range', '1499'],
    ['above range', '10001'],
  ])('rejects autonomous utterance idle %s', (_name, value) => {
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    utteranceIdleMs: ${value}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('voice.autoCapture.utteranceIdleMs');
  });
  it('defaults the composition phrases to a usable set', () => {
    const parsed = parsePoConfig(
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n',
      '/global.yaml',
    );
    // Unlike start and stop phrases these cannot default to empty: with no send phrase a
    // draft could be opened and never submitted.
    expect(resolveVoiceConfig(parsed.voice!).autoCapture).toMatchObject({
      composeOpenPhrases: ['hey po', 'po prompt'],
      composeSendPhrases: ["that's it", 'po send'],
      composeCancelPhrases: ['po cancel', 'scratch that'],
      composeUtteranceIdleMs: 1200,
      composeNudgeMs: 10_000,
    });
  });
  it('parses explicit composition phrases and timings', () => {
    const parsed = parsePoConfig(
      `voice:
  autoCapture:
    model: openai/gpt-4.1
    composeOpenPhrases:
      - start dictation
    composeSendPhrases:
      - all done
    composeCancelPhrases:
      - forget it
    composeUtteranceIdleMs: 900
    composeNudgeMs: 0
    tts:
      engine: macos-say
`,
      '/global.yaml',
    );
    expect(resolveVoiceConfig(parsed.voice!).autoCapture).toMatchObject({
      composeOpenPhrases: ['start dictation'],
      composeSendPhrases: ['all done'],
      composeCancelPhrases: ['forget it'],
      composeUtteranceIdleMs: 900,
      composeNudgeMs: 0,
    });
  });
  it('allows a compose-open phrase to double as a start phrase', () => {
    // Addressing the agent and opening a draft are the same gesture, and the shipped
    // defaults deliberately share `hey po`. Forbidding the overlap would make the
    // default configuration illegal.
    const parsed = parsePoConfig(
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: ["hey po"]\n    composeOpenPhrases: ["Hey, Po!"]\n    tts:\n      engine: macos-say\n',
      '/global.yaml',
    );
    expect(resolveVoiceConfig(parsed.voice!).autoCapture).toMatchObject({
      startPhrases: ['hey po'],
      composeOpenPhrases: ['Hey, Po!'],
    });
  });
  it.each([
    ['send and cancel', 'composeSendPhrases: ["all done"]\n    composeCancelPhrases: ["All, Done!"]'],
    ['open and send', 'composeOpenPhrases: ["all done"]\n    composeSendPhrases: ["all done"]'],
    ['open and cancel', 'composeOpenPhrases: ["all done"]\n    composeCancelPhrases: ["all done"]'],
    ['stop and send', 'stopPhrases: ["all done"]\n    composeSendPhrases: ["all done"]'],
    ['stop and cancel', 'stopPhrases: ["all done"]\n    composeCancelPhrases: ["all done"]'],
  ])('rejects a phrase claimed by both %s', (_name, body) => {
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    ${body}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('does not allow a phrase in both');
  });
  it.each([800, 1200, 3000])('accepts composition idle bound %i', (composeUtteranceIdleMs) => {
    const parsed = parsePoConfig(
      `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    composeUtteranceIdleMs: ${composeUtteranceIdleMs}\n    tts:\n      engine: macos-say\n`,
      '/config.yaml',
    );
    expect(resolveVoiceConfig(parsed.voice!).autoCapture?.composeUtteranceIdleMs).toBe(composeUtteranceIdleMs);
  });
  it.each([
    ['below range', '799'],
    ['above range', '3001'],
    ['fraction', '1200.5'],
  ])('rejects composition idle %s', (_name, value) => {
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    composeUtteranceIdleMs: ${value}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('voice.autoCapture.composeUtteranceIdleMs');
  });
  it.each([
    ['below range but not the off switch', '4999'],
    ['above range', '60001'],
    ['string', '"10000"'],
  ])('rejects composition nudge %s', (_name, value) => {
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    composeNudgeMs: ${value}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('voice.autoCapture.composeNudgeMs');
  });
  it.each([1000, 15_000, 120_000])('accepts autonomous transcription timeout bound %i', (timeoutMs) => {
    const parsed = parsePoConfig(
      `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    transcriptionTimeoutMs: ${timeoutMs}\n    tts:\n      engine: macos-say\n`,
      '/config.yaml',
    );
    expect(resolveVoiceConfig(parsed.voice!).autoCapture?.transcriptionTimeoutMs).toBe(timeoutMs);
  });
  it.each([
    ['string', '"15000"'],
    ['fraction', '15000.5'],
    ['below range', '999'],
    ['above range', '120001'],
  ])('rejects autonomous transcription timeout %s', (_name, value) => {
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    transcriptionTimeoutMs: ${value}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('voice.autoCapture.transcriptionTimeoutMs');
  });
  it.each([
    [
      'missing provider',
      'voice:\n  autoCapture:\n    model: gpt-4.1\n    tts:\n      engine: macos-say\n',
      'provider/model-id',
    ],
    [
      'missing model',
      'voice:\n  autoCapture:\n    model: openai/\n    tts:\n      engine: macos-say\n',
      'provider/model-id',
    ],
    [
      'model whitespace',
      'voice:\n  autoCapture:\n    model: openai/gpt 4.1\n    tts:\n      engine: macos-say\n',
      'provider/model-id',
    ],
    [
      'unknown autonomous field',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    typo: true\n    tts:\n      engine: macos-say\n',
      'unsupported voice.autoCapture field(s): typo',
    ],
    ['missing tts', 'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n', 'voice.autoCapture.tts'],
    [
      'invalid tts engine',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: cloud\n',
      'voice.autoCapture.tts.engine',
    ],
    [
      'unknown tts field',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      binary: /tmp/say\n',
      'unsupported voice.autoCapture.tts field(s): binary',
    ],
    [
      'invalid rate type',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      rate: "190"\n',
      'voice.autoCapture.tts.rate',
    ],
    [
      'rate below range',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      rate: 79\n',
      'voice.autoCapture.tts.rate',
    ],
    [
      'rate above range',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      rate: 501\n',
      'voice.autoCapture.tts.rate',
    ],
    [
      'phrases must be arrays',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: hey po\n    tts:\n      engine: macos-say\n',
      'voice.autoCapture.startPhrases',
    ],
    [
      'phrases must be strings',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: [1]\n    tts:\n      engine: macos-say\n',
      'voice.autoCapture.startPhrases',
    ],
    [
      'blank phrase',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: [" "]\n    tts:\n      engine: macos-say\n',
      'non-empty strings',
    ],
    [
      'normalized duplicate phrase',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: ["Hey, Po!", "hey po"]\n    tts:\n      engine: macos-say\n',
      'normalized duplicates',
    ],
    [
      'cross-list duplicate phrase',
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases: ["Hey Po"]\n    stopPhrases: ["hey, po"]\n    tts:\n      engine: macos-say\n',
      'both startPhrases and stopPhrases',
    ],
  ])('rejects invalid autonomous config: %s', (_name, content, message) => {
    expect(() => parsePoConfig(content, '/config.yaml')).toThrow(message);
  });
  it('rejects bounded autonomous phrase and voice violations', () => {
    const tooManyPhrases = Array.from({ length: 17 }, (_, index) => `phrase ${index}`)
      .map((phrase) => `      - ${phrase}`)
      .join('\n');
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    startPhrases:\n${tooManyPhrases}\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('at most 16');
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    stopPhrases: ["${'x'.repeat(65)}"]\n    tts:\n      engine: macos-say\n`,
        '/config.yaml',
      ),
    ).toThrow('at most 64');
    expect(() =>
      parsePoConfig(
        'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    stopPhrases: ["stop\\u0000now"]\n    tts:\n      engine: macos-say\n',
        '/config.yaml',
      ),
    ).toThrow('control characters');
    expect(() =>
      parsePoConfig(
        `voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n      voice: ${'x'.repeat(65)}\n`,
        '/config.yaml',
      ),
    ).toThrow('at most 64');
  });
  it('rejects unknown fields, invalid engines, and ambiguous models', () => {
    expect(() => parsePoConfig('voice:\n  typo: true\n', '/config.yaml')).toThrow('unsupported voice field(s): typo');
    expect(() => parsePoConfig('voice:\n  engine: cloud\n', '/config.yaml')).toThrow('voice.engine');
    expect(() =>
      parsePoConfig(
        'voice:\n  adapters:\n    openai-whisper:\n      model:\n        path: /a\n        id: turbo\n',
        '/config.yaml',
      ),
    ).toThrow('exactly one');
    expect(() =>
      parsePoConfig('voice:\n  adapters:\n    whisper-cpp:\n      model:\n        id: base\n', '/config.yaml'),
    ).toThrow('does not support');
    expect(() => parsePoConfig('voice:\n  unknown: true\n', '/config.yaml')).toThrow('unsupported voice');
    expect(() => parsePoConfig('- invalid\n', '/config.yaml')).toThrow('must be a YAML object');
    expect(() => parsePoConfig('modes: invalid\n', '/config.yaml')).toThrow('modes to be an object');
    expect(() => parsePoConfig('modes:\n  planning:\n    main:\n      model: ""\n', '/config.yaml')).toThrow(
      'non-empty string',
    );
    expect(() => parsePoConfig('voice:\n  recorder: invalid\n', '/config.yaml')).toThrow('voice.recorder');
    expect(() => parsePoConfig('voice:\n  adapters: invalid\n', '/config.yaml')).toThrow('voice.adapters');
    expect(() => parsePoConfig('voice:\n  adapters:\n    mlx-whisper: invalid\n', '/config.yaml')).toThrow(
      'mlx-whisper to be an object',
    );
    expect(() => parsePoConfig('voice:\n  adapters:\n    mlx-whisper:\n      model: {}\n', '/config.yaml')).toThrow(
      'exactly one',
    );
    expect(() => parsePoConfig('projectTrust: null\n', '/config.yaml')).toThrow('projectTrust must be');
  });
  it('deep merges voice and never inherits global project trust', async () => {
    const home = await temporaryRoot('po-home-');
    const repo = await temporaryRoot('po-repo-');
    await write(
      globalPoConfigPath(home, undefined, path),
      `projectTrust: always\nvoice:\n  language: en\n  recorder:\n    binary: /bin/ffmpeg\n  adapters:\n    openai-whisper:\n      binary: /bin/whisper\n      model:\n        id: turbo\n`,
    );
    await write(repositoryPoConfigPath(repo, undefined, path), `voice:\n  recorder:\n    device: none:3\n`);
    expect(await loadPoConfig(repo, home)).toMatchObject({
      projectTrust: 'ask',
      voice: {
        language: 'en',
        recorder: { binary: '/bin/ffmpeg', device: 'none:3' },
        adapters: { 'openai-whisper': { model: { id: 'turbo' } } },
      },
    });
  });
  it('keeps autonomous voice global-only while preserving repository STT merging', async () => {
    const home = await temporaryRoot('po-home-auto-');
    const repo = await temporaryRoot('po-repo-auto-');
    await write(
      globalPoConfigPath(home, undefined, path),
      `voice:
  autoCapture:
    model: openai/gpt-4.1-mini
    startPhrases: ["Hey Po"]
    tts:
      engine: macos-say
`,
    );
    await write(repositoryPoConfigPath(repo, undefined, path), 'voice:\n  recorder:\n    device: none:4\n');
    expect(await loadPoConfig(repo, home)).toMatchObject({
      voice: {
        recorder: { device: 'none:4' },
        autoCapture: {
          model: 'openai/gpt-4.1-mini',
          startPhrases: ['Hey Po'],
          tts: { engine: 'macos-say' },
        },
      },
    });

    await write(
      repositoryPoConfigPath(repo, undefined, path),
      'voice:\n  autoCapture:\n    model: openai/gpt-4.1\n    tts:\n      engine: macos-say\n',
    );
    await expect(loadPoConfig(repo, home)).rejects.toThrow('voice.autoCapture is global-only');
    expect(() =>
      mergePoConfigs(
        { projectTrust: 'ask' },
        {
          projectTrust: 'ask',
          voice: { autoCapture: { model: 'openai/gpt-4.1', tts: { engine: 'macos-say' } } },
        },
      ),
    ).toThrow('voice.autoCapture is global-only');
  });
  it('reads each native session from its own admitted home and locator, not the profile PO_HOME', async () => {
    const repo = await temporaryRoot('po-admitted-repo-');
    const profileHome = await temporaryRoot('po-profile-home-');
    await write(globalPoConfigPath(profileHome, undefined, path), 'editor:\n  command: profile\n');
    const session = async (sessionId: string, editor: string) => {
      const home = await temporaryRoot(`po-admitted-${sessionId}-`);
      await write(globalPoConfigPath(home, undefined, path), `editor:\n  command: ${editor}\n`);
      return {
        cwd: repo,
        sessionId,
        environment: { PO_HOME: profileHome },
        configHomeDirectory: home,
        configEnvironment: {},
        session: { appendCustomEntry: vi.fn() },
      } as unknown as PoHeadlessExecutionContext;
    };
    const fileSystem = createNodePlatform().env(repo);
    const [firstSession, secondSession] = await Promise.all([session('first', 'vim'), session('second', 'nano')]);
    const [first, second] = await Promise.all([
      createNativePoConfigContext(firstSession, fileSystem, undefined, path),
      createNativePoConfigContext(secondSession, fileSystem, undefined, path),
    ]);
    expect(first.settings.editor?.command).toBe('vim');
    expect(second.settings.editor?.command).toBe('nano');
  });
  it('ignores legacy config without copying or falling back to it', async () => {
    const home = await temporaryRoot('po-isolated-home-');
    const repo = await temporaryRoot('po-isolated-repo-');
    const legacyGlobal = path.join(home, '.pi', '.doom', 'config.yaml');
    const legacyRepository = path.join(repo, '.doom', 'config.yaml');
    await write(legacyGlobal, 'invalid: [yaml\n');
    await write(legacyRepository, 'invalid: [yaml\n');

    expect((await loadPoConfig(repo, home, {})).projectTrust).toBe('ask');
    expect((await loadPoConfigLenient(repo, home, {})).diagnostics).toEqual([]);
    const layers = await loadPoConfigLayers(repo, home, {});
    expect(layers.globalFile.exists).toBe(false);
    expect(layers.repositoryFile.exists).toBe(false);
    await expect(fs.access(globalPoConfigPath(home, undefined, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(repositoryPoConfigPath(repo, undefined, path))).rejects.toMatchObject({ code: 'ENOENT' });

    await write(globalPoConfigPath(home, undefined, path), 'editor:\n  command: vim\n');
    await write(repositoryPoConfigPath(repo, undefined, path), 'projectTrust: never\n');
    expect(await loadPoConfig(repo, home, {})).toMatchObject({ editor: { command: 'vim' }, projectTrust: 'never' });
    expect((await loadPoConfigLenient(repo, home, {})).config.projectTrust).toBe('never');
    expect((await loadPoConfigLayers(repo, home, {})).originOf(['projectTrust'])).toBe('repository');
    expect(await fs.readFile(legacyGlobal, 'utf8')).toBe('invalid: [yaml\n');
    expect(await fs.readFile(legacyRepository, 'utf8')).toBe('invalid: [yaml\n');
  });
  it('uses stable paths and singleton config service bindings', async () => {
    const service = new PoConfigService(await configContext('/missing'));
    expect(globalPoConfigPath('/home/test', undefined, path)).toBe('/home/test/.po/config.yaml');
    expect(repositoryPoConfigPath('/repo', undefined, path)).toBe('/repo/.po/config.yaml');
    // One contract answers under the service name, and the service keeps its snapshot frozen.
    expect(PO_CONFIG_CONTRACT.name).toBe(PO_CONFIG_SERVICE);
    expect(Object.isFrozen(service.getSnapshot())).toBe(true);
    expect(service.getSnapshot().settings).toEqual({
      projectTrust: 'ask',
      modes: undefined,
      editor: undefined,
      voice: undefined,
    });
  });
  it('streams the current config snapshot and then each replacement', async () => {
    const [first, second] = [await configContext('/first'), await configContext('/second')];
    const service = new PoConfigService(first);
    const seen = await Effect.runPromise(
      service.changes().pipe(
        Stream.tap((context) => Effect.sync(() => context === first && service.replaceSnapshot(second))),
        Stream.take(2),
        Stream.runCollect,
      ),
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(first);
    expect(seen[1]).toBe(second);
  });
  it('publishes refreshed settings, keeps the last good copy on a bad read, and skips a superseded binding', async () => {
    const service = new PoConfigService(await configContext('/refresh'));
    const before = service.getSnapshot();
    const edited = { ...before.settings, editor: { command: 'nano' } };

    expect(
      await refreshPoConfigSettings(
        service,
        async () => edited,
        () => true,
      ),
    ).toBe(true);
    expect(service.getSnapshot().settings.editor?.command).toBe('nano');
    expect(service.getSnapshot().harness).toBe(before.harness);
    expect(Object.isFrozen(service.getSnapshot().settings)).toBe(true);

    const good = service.getSnapshot();
    await expect(
      refreshPoConfigSettings(
        service,
        async () => {
          throw new Error('invalid YAML');
        },
        () => true,
      ),
    ).rejects.toThrow('invalid YAML');
    expect(service.getSnapshot()).toBe(good);

    expect(
      await refreshPoConfigSettings(
        service,
        async () => before.settings,
        () => false,
      ),
    ).toBe(false);
    expect(service.getSnapshot()).toBe(good);
  });
  it('resolves planning storage from home, absolute, and repository-relative paths', () => {
    expect(resolvePlanningPlansDirectory(undefined, '/repo', '/home/test', path)).toBe('/home/test/.po/plans');
    expect(resolvePlanningPlansDirectory('~/custom-plans', '/repo', '/home/test', path)).toBe(
      '/home/test/custom-plans',
    );
    expect(resolvePlanningPlansDirectory('/var/plans', '/repo', '/home/test', path)).toBe('/var/plans');
    expect(resolvePlanningPlansDirectory('.po/plans', '/repo', '/home/test', path)).toBe('/repo/.po/plans');
    expect(() => resolvePlanningPlansDirectory('~other/plans', '/repo', '/home/test', path)).toThrow('home aliases');
  });
  it('parses and merges repository planning storage over the global value', () => {
    const globalConfig = parsePoConfig('modes:\n  planning:\n    plansDirectory: ~/global-plans\n', '/global.yaml');
    const repositoryConfig = parsePoConfig(
      'modes:\n  planning:\n    plansDirectory: .po/repository-plans\n',
      '/repo.yaml',
    );

    expect(mergePoConfigs(globalConfig, repositoryConfig).modes?.planning?.plansDirectory).toBe('.po/repository-plans');
    expect(() => parsePoConfig('modes:\n  planning:\n    plansDirectory: ""\n', '/config.yaml')).toThrow(
      'non-empty string',
    );
  });
  it('parses autocompact settings in both the typed and the cockpit-written string form', () => {
    const typed = parsePoConfig(
      'modes:\n  autocompact:\n    enabled: false\n    model: openai/gpt-5\n    thinking: low\n    thresholds:\n      pass1: 0.4\n',
      '/config.yaml',
    );
    expect(typed.modes?.autocompact).toEqual({
      enabled: false,
      model: 'openai/gpt-5',
      thinking: 'low',
      thresholds: { pass1: 0.4 },
    });

    const written = parsePoConfig(
      "modes:\n  autocompact:\n    enabled: 'true'\n    thresholds:\n      pass2: '0.8'\n      pass3: '0.9'\n",
      '/config.yaml',
    );
    expect(written.modes?.autocompact).toEqual({ enabled: true, thresholds: { pass2: 0.8, pass3: 0.9 } });
  });
  it('rejects autocompact values the runtime could not act on', () => {
    expect(() => parsePoConfig('modes:\n  autocompact:\n    enabled: sometimes\n', '/config.yaml')).toThrow(
      'modes.autocompact.enabled to be true or false',
    );
    expect(() => parsePoConfig('modes:\n  autocompact:\n    thresholds:\n      pass1: 1.5\n', '/config.yaml')).toThrow(
      'modes.autocompact.thresholds.pass1 to be a number',
    );
    expect(() => parsePoConfig('modes:\n  autocompact:\n    thinking: turbo\n', '/config.yaml')).toThrow(
      'modes.autocompact.thinking to be one of',
    );
    expect(() => parsePoConfig('modes:\n  autocompact:\n    passes: 4\n', '/config.yaml')).toThrow(
      'unsupported modes.autocompact field(s): passes',
    );
  });
  it('merges autocompact per key so a repository can pin one axis', () => {
    const globalConfig = parsePoConfig(
      'modes:\n  autocompact:\n    model: openai/gpt-5\n    thresholds:\n      pass1: 0.4\n      pass2: 0.7\n',
      '/global.yaml',
    );
    const repositoryConfig = parsePoConfig('modes:\n  autocompact:\n    thresholds:\n      pass2: 0.8\n', '/repo.yaml');

    expect(mergePoConfigs(globalConfig, repositoryConfig).modes?.autocompact).toEqual({
      model: 'openai/gpt-5',
      thresholds: { pass1: 0.4, pass2: 0.8 },
    });
  });
  it('parses per-model absolute token checkpoints', () => {
    const parsed = parsePoConfig(
      'modes:\n  autocompact:\n    overrides:\n      - model: claude-opus-4-[6-9]\n        tokens:\n          pass1: 75000\n          pass2: 150000\n          pass3: 200000\n      - model: anthropic/claude-opus-4-6\n        tokens:\n          pass2: 150000\n',
      '/config.yaml',
    );
    expect(parsed.modes?.autocompact).toEqual({
      overrides: [
        { model: 'claude-opus-4-[6-9]', tokens: { pass1: 75_000, pass2: 150_000, pass3: 200_000 } },
        { model: 'anthropic/claude-opus-4-6', tokens: { pass2: 150_000 } },
      ],
    });
  });
  it('rejects autocompact overrides the runtime could not act on', () => {
    expect(() => parsePoConfig('modes:\n  autocompact:\n    overrides: 3\n', '/config.yaml')).toThrow(
      'modes.autocompact.overrides to be a list',
    );
    expect(() =>
      parsePoConfig(
        'modes:\n  autocompact:\n    overrides:\n      - tokens:\n          pass1: 75000\n',
        '/config.yaml',
      ),
    ).toThrow('modes.autocompact.overrides[0].model');
    expect(() =>
      parsePoConfig("modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n", '/config.yaml'),
    ).toThrow('modes.autocompact.overrides[0].tokens to be an object');
    // An entry that pins nothing reads like a working override but changes nothing.
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens: {}\n",
        '/config.yaml',
      ),
    ).toThrow('requires one of modes.autocompact.overrides[0].tokens.pass1, pass2, or pass3');
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens:\n          pass1: 0\n",
        '/config.yaml',
      ),
    ).toThrow('modes.autocompact.overrides[0].tokens.pass1 to be an integer of at least 1');
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens:\n          pass1: 7.5\n",
        '/config.yaml',
      ),
    ).toThrow('modes.autocompact.overrides[0].tokens.pass1 to be an integer');
    // The ratios accept the cockpit's string form; these keys are hand-written only.
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens:\n          pass1: '75000'\n",
        '/config.yaml',
      ),
    ).toThrow('modes.autocompact.overrides[0].tokens.pass1 to be an integer');
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens:\n          pass4: 75000\n",
        '/config.yaml',
      ),
    ).toThrow('unsupported modes.autocompact.overrides[0].tokens field(s): pass4');
    expect(() =>
      parsePoConfig(
        "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        window: 1000000\n",
        '/config.yaml',
      ),
    ).toThrow('unsupported modes.autocompact.overrides[0] field(s): window');
  });
  it('replaces the whole override list rather than merging it entry by entry', () => {
    const globalConfig = parsePoConfig(
      "modes:\n  autocompact:\n    model: openai/gpt-5\n    overrides:\n      - model: 'claude-opus-*'\n        tokens:\n          pass1: 75000\n",
      '/global.yaml',
    );
    const repositoryConfig = parsePoConfig(
      "modes:\n  autocompact:\n    overrides:\n      - model: 'gpt-5'\n        tokens:\n          pass1: 30000\n",
      '/repo.yaml',
    );

    // First-match-wins would have no answer for how two files interleave, so one list wins whole.
    expect(mergePoConfigs(globalConfig, repositoryConfig).modes?.autocompact).toEqual({
      model: 'openai/gpt-5',
      overrides: [{ model: 'gpt-5', tokens: { pass1: 30_000 } }],
    });
    // A repository that says nothing about overrides still inherits the global list.
    expect(
      mergePoConfigs(globalConfig, parsePoConfig('modes:\n  autocompact:\n    thinking: low\n', '/repo.yaml')).modes
        ?.autocompact?.overrides,
    ).toEqual([{ model: 'claude-opus-*', tokens: { pass1: 75_000 } }]);
  });
  it('publishes the config service and merges planning, editor, and adapter fallbacks', async () => {
    const probe = new PoConfigService(await configContext('/missing'));
    expect(probe.getSnapshot().settings).toBeDefined();
    expect(
      mergePoConfigs(
        {
          projectTrust: 'always',
          editor: { command: 'code' },
          modes: { planning: { main: { model: 'global', thinking: 'high' } } },
          voice: { adapters: { 'mlx-whisper': { binary: '/mlx', model: { id: 'base' } } } },
        },
        {
          projectTrust: 'never',
          modes: { planning: { main: { thinking: 'max' } } },
          voice: { adapters: { 'mlx-whisper': { model: { id: 'large' } } } },
        },
      ),
    ).toMatchObject({
      projectTrust: 'never',
      editor: { command: 'code' },
      modes: { planning: { main: { model: 'global', thinking: 'max' } } },
      voice: { adapters: { 'mlx-whisper': { binary: '/mlx', model: { id: 'large' } } } },
    });
  });
});
