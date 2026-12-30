import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { HARNESS_STATE_POINTER, createHarnessSessionAsync, loadHarnessStateAsync } from '../src/exports/harnessStore';
import type { PresetsConfig } from '../src/exports/presets';
import { inlineProfile } from '../src/exports/profiles';
import { applyPresetAsync, applyPersonaAsync, applyProfileAsync } from '../src/exports/selectionSwitch';
import { readHarnessState } from '../src/services/harnessState';
import { loadProfilesAsync } from '../src/services/profiles';
import { createNativePoConfigContext, PO_CONFIG_ENTRY_TYPE } from '../src/services/sessionConfig';
import { testFs, ioContext } from './testFs';
const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

async function session() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-selection-async-')));
  temporaries.push(root);
  const temporaryDirectory = path.join(root, 'tmp');
  fs.mkdirSync(temporaryDirectory, { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', 'ada'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'ada', 'SOUL.md'), 'Never invent metrics.');
  fs.mkdirSync(path.join(root, 'agents', 'empty'), { recursive: true });
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    'profiles:\n  writer:\n    persona: agents/ada\n    env:\n      WRITER_MODE: strict\n',
  );
  const state = { ...readHarnessState({}, undefined, path), root, temporaryDirectory };
  const environment: NodeJS.ProcessEnv = {};
  await createHarnessSessionAsync(
    testFs,
    state,
    { directory: temporaryDirectory, environment, pid: process.pid },
    context,
    path,
  );
  return { root, state, environment, env: createNodePlatform().env(root) };
}

describe('async selection switches', () => {
  it('reads only the latest valid selection and transition', async () => {
    const { root, environment, env } = await session();
    const selection = { version: 1, preset: 'builder', domains: [] };
    const transition = {
      version: 1,
      operationId: 'restore',
      active: selection,
      target: selection,
      strategy: 'process-relaunch',
      phase: 'aborted',
    };
    let visited = 0;
    const execution = {
      sessionId: 'bounded-config',
      cwd: root,
      environment,
      configHomeDirectory: root,
      session: {
        entriesNewestFirst() {
          throw new Error('History read');
        },
        entries() {
          throw new Error('History read');
        },
        async customSnapshot(customType: string, validator: { schemaId: string; accepts(data: unknown): boolean }) {
          // Session config overrides are read too; this branch holds none.
          if (customType === 'po-config:session-overrides') return { available: true };
          visited++;
          expect(validator.schemaId).toContain(':valid:v1');
          expect(validator.accepts({ version: 'malformed' })).toBe(false);
          expect(validator.accepts(null)).toBe(false);
          const data = customType === PO_CONFIG_ENTRY_TYPE ? selection : transition;
          expect(validator.accepts(data)).toBe(true);
          return { available: true, entry: { data } };
        },
        async appendCustomEntry() {
          throw new Error('Aborted transitions must not be acknowledged');
        },
      },
    } as unknown as PoHeadlessExecutionContext;
    const restored = await createNativePoConfigContext(execution, env, context, path);
    expect(visited).toBe(2);
    expect(restored.pendingSelection).toBeUndefined();
    expect(restored.requiresRelaunch).toBe(false);
  });

  it.each(['unsupported', 'unavailable'])('preserves defaults when snapshots are %s', async (availability) => {
    const { root, environment, env } = await session();
    const execution = {
      sessionId: 'missing-config',
      cwd: root,
      environment,
      configHomeDirectory: root,
      session: {
        entries() {
          throw new Error('History read');
        },
        entriesNewestFirst() {
          throw new Error('History read');
        },
        customSnapshot: availability === 'unsupported' ? undefined : async () => ({ available: false }),
        appendCustomEntry() {
          throw new Error('No backfill');
        },
      },
    } as unknown as PoHeadlessExecutionContext;
    expect(await createNativePoConfigContext(execution, env, context, path)).toMatchObject({
      pendingSelection: undefined,
      requiresRelaunch: false,
    });
  });

  it('apply a profile: persona file, environment defaults and state', async () => {
    const { root, state, environment, env } = await session();
    const [profile] = await loadProfilesAsync(testFs, root, ioContext, path.join(root, 'no-home'), undefined, path);
    const summary = await applyProfileAsync(
      env,
      profile!,
      state,
      context,
      { environment, host: { pid: process.pid, temporaryDirectory: os.tmpdir() } },
      path,
    );
    expect(summary).toBe('Loaded writer: persona agents/ada; env defaults WRITER_MODE.');

    const personaFile = path.join(state.temporaryDirectory, 'persona.md');
    expect(fs.readFileSync(personaFile, 'utf8')).toContain('Never invent metrics.');
    expect(fs.statSync(personaFile).mode & 0o777).toBe(0o600);
    expect(environment.WRITER_MODE).toBe('strict');
    const loaded = await loadHarnessStateAsync(env, environment, context, undefined, path, { pid: process.pid });
    expect(loaded.filePath).toBe(environment[HARNESS_STATE_POINTER]);
    expect(loaded.state).toMatchObject({
      personaFile,
      profile: 'writer',
      profileEnvironment: { WRITER_MODE: 'strict' },
    });
  });

  it('apply an inline profile from its own prompt without a persona directory', async () => {
    // Arrange
    const { state, environment, env } = await session();
    const profile = inlineProfile({
      name: 'mailbox',
      source: 'unsendbox:mailbox',
      files: { 'SOUL.md': 'Keep handoffs clean.' },
    });

    // Act
    const summary = await applyProfileAsync(
      env,
      profile,
      state,
      context,
      { environment, host: { pid: process.pid, temporaryDirectory: os.tmpdir() } },
      path,
    );

    // Assert
    expect(summary).toContain('Loaded mailbox');
    expect(fs.readFileSync(path.join(state.temporaryDirectory, 'persona.md'), 'utf8')).toBe(
      `${profile.personaPrompt}\n`,
    );
  });
  it('report a persona with nothing readable', async () => {
    const { state, environment, env } = await session();
    expect(
      await applyPersonaAsync(
        env,
        'agents/empty',
        state,
        context,
        { environment, host: { pid: process.pid, temporaryDirectory: os.tmpdir() } },
        path,
      ),
    ).toBe(false);
  });

  it('apply a preset and the hook groups of its layers', async () => {
    const { root, state, environment, env } = await session();
    const config: PresetsConfig = {
      layers: {
        base: { baseDirectory: root, hookGroups: ['lint'] },
        extra: { baseDirectory: root },
      },
      defaultPreset: 'builder',
      preset: { builder: { description: 'Build.', layers: ['base', 'extra'] } },
    };
    const next = await applyPresetAsync(
      env,
      config,
      'builder',
      state,
      context,
      {
        environment,
        host: { pid: process.pid, temporaryDirectory: os.tmpdir() },
        compositionFingerprint: 'abc',
        childExtensions: ['/x.js'],
      },
      path,
    );
    expect(next).toMatchObject({
      preset: 'builder',
      layers: ['base', 'extra'],
      compositionFingerprint: 'abc',
      childExtensions: ['/x.js'],
    });
    expect(
      (await loadHarnessStateAsync(env, environment, context, undefined, path, { pid: process.pid })).state,
    ).toEqual(next);
  });
});
