import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readPoConfig } from '../src/services/config';
import { readPoConfigLenient } from '../src/services/config';
import { readPoConfigLayers } from '../src/services/config';
import {
  configLeafKeys,
  configScopeOf,
  mergePoConfigs,
  mergeGlobalConfigLayer,
  nonPortableConfigText,
  parsePoConfig,
  resolveVoiceConfig,
} from '../src/services/configPolicy';
import { setPoConfigValueAsync } from '../src/services/configWriter';
import { unsetPoConfigValueAsync } from '../src/services/configWriter';
import { writePoConfigValuesAsync } from '../src/services/configWriter';
import { poConfigCandidates } from '../src/services/layeredConfig';
import { testFs, ioContext } from './testFs';

/**
 * Scope, made answerable.
 *
 * The merge has always decided per field which file a key is read from, but it
 * decided it by doing it, so nothing could ask. These pin the answer against
 * the merge itself, so the table cannot drift from the behaviour it describes.
 */

const temporaries: string[] = [];

function workspace(): { home: string; repo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-config-scope-'));
  temporaries.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  return { home, repo };
}

function writeGlobal(home: string, yaml: string): void {
  fs.writeFileSync(path.join(home, '.po', 'config.yaml'), yaml);
}

function writeRepository(repo: string, yaml: string): void {
  fs.writeFileSync(path.join(repo, '.po', 'config.yaml'), yaml);
}

afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

describe('Desktop distribution defaults', () => {
  it('defaults all effective reads without changing portable configuration or user files', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'projectTrust: ask\n');
    const desktop = { PO_DISTRIBUTION: 'desktop' };
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).computerUse,
    ).toBeUndefined();
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop })).computerUse
        ?.enabled,
    ).toBe(true);
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop })).computerUse
        ?.enabled,
    ).toBe(true);
    expect(
      (await readPoConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop })).config
        .computerUse?.enabled,
    ).toBe(true);
    const layers = await readPoConfigLayers(testFs, undefined, ioContext, {
      path,
      homeDirectory: home,
      environment: desktop,
    });
    expect(layers.effective.computerUse?.enabled).toBe(true);
    expect(layers.originOf(['computerUse', 'enabled'])).toBe('default');
    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toBe('projectTrust: ask\n');
    writeGlobal(home, 'computerUse:\n  enabled: false\n');
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop })).computerUse
        ?.enabled,
    ).toBe(false);
    expect(
      (await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop })).originOf(
        ['computerUse', 'enabled'],
      ),
    ).toBe('host');
    writeRepository(repo, 'computerUse:\n  enabled: true\n');
    await expect(
      readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: desktop }),
    ).rejects.toThrow('global-only');
  });
});

describe('Desktop environment settings', () => {
  it('reads the policy from the global file only, accepts settings-page text lists, and rejects bad values', async () => {
    const { home, repo } = workspace();
    writeGlobal(
      home,
      'desktopEnvironment:\n  inherit: core\n  exclude: "*_TOKEN, AWS_*"\n  includeOnly: [JAVA_HOME]\n  set:\n    PO_HELLO: world\n',
    );
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).desktopEnvironment,
    ).toEqual({
      inherit: 'core',
      exclude: ['*_TOKEN', 'AWS_*'],
      includeOnly: ['JAVA_HOME'],
      set: { PO_HELLO: 'world' },
    });
    expect(configScopeOf(['desktopEnvironment', 'exclude'])).toBe('host');
    expect(() => parsePoConfig('desktopEnvironment:\n  inherit: none\n', 'x')).toThrow('all or core');
    expect(() => parsePoConfig('desktopEnvironment:\n  set:\n    PORT: 8080\n', 'x')).toThrow(
      'variable names to strings',
    );
    expect(() => parsePoConfig('desktopEnvironment:\n  set:\n    "BAD-NAME": x\n', 'x')).toThrow('variable names');
    writeRepository(repo, 'desktopEnvironment:\n  inherit: all\n');
    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      'desktopEnvironment is global-only',
    );
  });
});
describe('browse settings', () => {
  it('reads engine and fallback from the global file only and rejects unknown values', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'browse:\n  engine: cloak\n  fallback: chrome-for-testing\n');
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).browse,
    ).toEqual({ engine: 'cloak', fallback: 'chrome-for-testing' });
    expect(configScopeOf(['browse', 'engine'])).toBe('host');
    expect(() => parsePoConfig('browse:\n  engine: firefox\n', 'x')).toThrow('browse.engine');
    writeRepository(repo, 'browse:\n  fallback: none\n');
    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      'browse is global-only',
    );
  });
});
describe('ios settings', () => {
  it('reads the simulator pool, helper and device from the global file only', async () => {
    const { home, repo } = workspace();
    writeGlobal(
      home,
      [
        'ios:',
        '  pool:',
        '    minBooted: 0',
        '    maxBooted: 2',
        '    maxDevices: 4',
        '    idleShutdownMinutes: 15',
        '    waitTimeoutSeconds: 0',
        '    deviceType: iPhone 16',
        '    runtime: iOS-18-2',
        '  helperPath: /opt/po/ios-helper',
        '  device:',
        '    developmentTeam: ABCDE12345',
        '',
      ].join('\n'),
    );
    expect((await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).ios).toEqual({
      pool: {
        minBooted: 0,
        maxBooted: 2,
        maxDevices: 4,
        idleShutdownMinutes: 15,
        waitTimeoutSeconds: 0,
        deviceType: 'iPhone 16',
        runtime: 'iOS-18-2',
      },
      helperPath: '/opt/po/ios-helper',
      device: { developmentTeam: 'ABCDE12345' },
    });
    expect(configScopeOf(['ios', 'pool', 'maxBooted'])).toBe('host');
    writeRepository(repo, 'ios:\n  helperPath: /tmp/helper\n');
    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      'ios is global-only',
    );
  });

  it('rejects invalid types, ranges, pool ordering and unknown keys', () => {
    expect(() => parsePoConfig('ios: true\n', 'x')).toThrow('ios to be an object');
    expect(() => parsePoConfig('ios:\n  pool:\n    minBooted: -1\n', 'x')).toThrow('ios.pool.minBooted');
    expect(() => parsePoConfig('ios:\n  pool:\n    maxBooted: 0\n', 'x')).toThrow('ios.pool.maxBooted');
    expect(() => parsePoConfig('ios:\n  pool:\n    maxDevices: 1.5\n', 'x')).toThrow('ios.pool.maxDevices');
    expect(() => parsePoConfig('ios:\n  pool:\n    idleShutdownMinutes: 0\n', 'x')).toThrow(
      'ios.pool.idleShutdownMinutes',
    );
    expect(() => parsePoConfig('ios:\n  pool:\n    waitTimeoutSeconds: "5"\n', 'x')).toThrow(
      'ios.pool.waitTimeoutSeconds',
    );
    expect(() => parsePoConfig('ios:\n  pool:\n    deviceType: ""\n', 'x')).toThrow('ios.pool.deviceType');
    expect(() => parsePoConfig('ios:\n  pool:\n    runtime: 18\n', 'x')).toThrow('ios.pool.runtime');
    expect(() => parsePoConfig('ios:\n  helperPath: " "\n', 'x')).toThrow('ios.helperPath');
    expect(() => parsePoConfig('ios:\n  device:\n    developmentTeam: ""\n', 'x')).toThrow(
      'ios.device.developmentTeam',
    );
    expect(() => parsePoConfig('ios:\n  pool:\n    minBooted: 3\n    maxBooted: 2\n', 'x')).toThrow(
      'minBooted to be at most ios.pool.maxBooted',
    );
    expect(() => parsePoConfig('ios:\n  pool:\n    maxBooted: 3\n    maxDevices: 2\n', 'x')).toThrow(
      'maxBooted to be at most ios.pool.maxDevices',
    );
    expect(() => parsePoConfig('ios:\n  pool:\n    minBooted: 3\n    maxDevices: 2\n', 'x')).toThrow(
      'minBooted to be at most ios.pool.maxDevices',
    );
    expect(() => parsePoConfig('ios:\n  simulator: x\n', 'x')).toThrow('unsupported ios field');
    expect(() => parsePoConfig('ios:\n  pool:\n    count: 1\n', 'x')).toThrow('unsupported ios.pool field');
  });

  it('persists per-phone scalar availability globally and rejects unsafe keys and enum values', async () => {
    const { home, repo } = workspace();
    const udid = '00008110-001A000000000001';
    const file = path.join(home, '.po', 'config.yaml');
    const key = ['ios', 'device', 'availability', udid];
    await setPoConfigValueAsync(testFs, file, key, 'excluded', ioContext, { path });
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).ios?.device
        ?.availability,
    ).toEqual({ [udid]: 'excluded' });
    expect(configScopeOf(key)).toBe('host');
    const before = fs.readFileSync(file, 'utf8');
    await expect(setPoConfigValueAsync(testFs, file, key, 'allowed', ioContext, { path })).rejects.toThrow(
      'availability',
    );
    await expect(
      setPoConfigValueAsync(testFs, file, ['ios', 'device', 'availability', 'bad.key'], 'available', ioContext, {
        path,
      }),
    ).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    for (const key of ['__proto__', 'constructor', 'not-a-udid']) {
      expect(() => parsePoConfig(`ios:\n  device:\n    availability:\n      ${key}: available\n`, 'x')).toThrow(
        'availability',
      );
    }
    expect(() => parsePoConfig('ios:\n  device:\n    developmentTeam: wrong\n', 'x')).toThrow('developmentTeam');
    writeRepository(repo, `ios:\n  device:\n    availability:\n      ${udid}: excluded\n`);
    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      'global-only',
    );
    await unsetPoConfigValueAsync(testFs, file, key, ioContext, { path });
    expect(
      (await readPoConfigLayers(testFs, undefined, ioContext, { path, homeDirectory: home, environment: {} })).valueAt(
        key,
      ),
    ).toBeUndefined();
  });

  it('reports unknown ios keys as diagnostics in a lenient parse', () => {
    const result = parsePoConfig('ios:\n  helperPath: /h\n  pool:\n    extra: 1\n', 'x', { lenient: true });
    expect(result.config.ios).toEqual({ helperPath: '/h', pool: {} });
    expect(result.diagnostics.map((entry) => entry.path)).toEqual(['ios.pool.extra']);
  });
});
describe('runner settings', () => {
  const yaml = 'runner:\n  maxHeavyJobs: 3\n  commandCaps: [{ id: build, limit: 1, commands: [xcodebuild, cargo] }]\n';

  it('reads and writes only the host layer, never portable settings', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, yaml);
    const runner = { maxHeavyJobs: 3, commandCaps: [{ id: 'build', limit: 1, commands: ['xcodebuild', 'cargo'] }] };
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).runner,
    ).toEqual(runner);
    expect(configScopeOf(['runner', 'commandCaps'])).toBe('host');
    expect(nonPortableConfigText(yaml).sort()).toEqual(['runner.commandCaps', 'runner.maxHeavyJobs']);
    expect(mergeGlobalConfigLayer({ runner }, {})).toEqual({});
    await writePoConfigValuesAsync(
      testFs,
      path.join(home, '.po', 'config.yaml'),
      [{ keyPath: ['runner', 'maxHeavyJobs'], value: 2 }],
      ioContext,
      { path, scope: 'host' },
    );
    expect(
      (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).runner
        ?.maxHeavyJobs,
    ).toBe(2);
    writeRepository(repo, yaml);
    await expect(readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).rejects.toThrow(
      'runner is host-only',
    );
  });

  it('bounds the rules and validates IDs, limits and literal basenames', () => {
    for (const value of [0, '"1"', 1.5, 9007199254740992])
      expect(() => parsePoConfig(`runner: { maxHeavyJobs: ${value} }`, 'host')).toThrow('runner.maxHeavyJobs');
    const cap = { id: 'build', commands: ['cargo'], limit: 1 };
    const parseCaps = (commandCaps: unknown) => parsePoConfig(JSON.stringify({ runner: { commandCaps } }), 'host');
    const parseCapsLeniently = (commandCaps: unknown) =>
      parsePoConfig(JSON.stringify({ runner: { commandCaps } }), 'host', { lenient: true });
    for (const id of ['heavy', 'Bad ID', 'a'.repeat(33)]) expect(() => parseCaps([{ ...cap, id }])).toThrow('.id');
    expect(() => parseCaps([cap, cap])).toThrow('.id');
    expect(() => parseCaps(Array.from({ length: 33 }, (_, i) => ({ ...cap, id: `build-${i}` })))).toThrow('at most 32');
    for (const commands of [[], ['/bin/cargo'], ['cargo test'], ['cargo*'], Array(33).fill('cargo')])
      expect(() => parseCaps([{ ...cap, commands }])).toThrow('literal executable basenames');
    for (const limit of [undefined, 0, '1', 9007199254740992])
      expect(() => parseCaps([{ ...cap, limit }])).toThrow('.limit');
    expect(parseCapsLeniently([{ ...cap, extra: 1 }]).diagnostics[0]?.path).toBe('runner.commandCaps[0].extra');
    expect(parseCapsLeniently([{ ...cap, id: 'heavy' }])).toMatchObject({
      config: { runner: undefined },
      diagnostics: [{ path: 'runner', kind: 'invalid-value' }],
    });
  });
});

describe('which file a key may be written to', () => {
  it('agrees with the merge about the keys the merge reads from one side only', () => {
    // The merge is the specification. If someone changes it, one of these fails
    // rather than the table quietly describing behaviour that no longer exists.
    const globalConfig = mergePoConfigs(
      { projectTrust: 'ask', editor: { command: 'from-global' } },
      { projectTrust: 'never', editor: { command: 'from-repository' } },
    );

    expect(globalConfig.editor?.command).toBe('from-global');
    expect(configScopeOf(['editor', 'command'])).toBe('host');

    expect(globalConfig.projectTrust).toBe('never');
    expect(configScopeOf(['projectTrust'])).toBe('repository');
  });

  it('keeps voice mode and autonomous capture global only', () => {
    expect(() => mergePoConfigs({ projectTrust: 'ask' }, { projectTrust: 'ask', voice: { mode: 'live' } })).toThrow(
      'voice.mode is global-only',
    );
    expect(() =>
      mergePoConfigs(
        { projectTrust: 'ask' },
        { projectTrust: 'ask', voice: { autoCapture: { model: 'a/b', tts: { engine: 'macos-say' } } } },
      ),
    ).toThrow('global-only');

    const merged = mergePoConfigs(
      {
        projectTrust: 'ask',
        voice: {
          mode: 'live',
          engine: 'whisper-cpp',
          autoCapture: { model: 'a/b', tts: { engine: 'macos-say' } },
        },
      },
      { projectTrust: 'ask', voice: { language: 'en' } },
    );
    expect(merged.voice).toMatchObject({
      mode: 'live',
      engine: 'whisper-cpp',
      language: 'en',
      autoCapture: { model: 'a/b' },
    });
    expect(configScopeOf(['voice', 'mode'])).toBe('host');
    expect(configScopeOf(['voice', 'autoCapture'])).toBe('host');
    expect(configScopeOf(['voice', 'autoCapture', 'tts', 'rate'])).toBe('host');
  });

  it('keeps the computer-use opt-in global only', () => {
    expect(
      mergePoConfigs({ projectTrust: 'ask', computerUse: { enabled: true } }, { projectTrust: 'ask' }).computerUse
        ?.enabled,
    ).toBe(true);
    expect(configScopeOf(['computerUse', 'enabled'])).toBe('host');
    expect(() =>
      mergePoConfigs({ projectTrust: 'ask' }, { projectTrust: 'ask', computerUse: { enabled: true } }),
    ).toThrow('global-only');
  });
  it('lets a repository override the keys the merge merges', () => {
    expect(configScopeOf(['modes', 'planning', 'main', 'model'])).toBe('both');
    expect(configScopeOf(['modes', 'planning', 'subagents', 'model'])).toBe('both');
    expect(configScopeOf(['selection', 'profile'])).toBe('both');
    expect(configScopeOf(['voice', 'language'])).toBe('both');
  });

  const liveDefaults = {
    screenPlanner: false,
    provider: 'codex-hybrid',
    realtimeModel: 'gpt-realtime-2.1',
    visionModel: 'gpt-6.1-terra',
  };
  it('defaults declared Live blocks without enabling desktop access', () => {
    const config = parsePoConfig('voice: {live: {}}\ncomputerUse: {liveDesktop: {}}', '/c.yaml');
    expect(config.voice?.live).toEqual(liveDefaults);
    expect(config.computerUse).toEqual({
      liveDesktop: {
        enabled: false,
        vision: false,
        control: false,
        hybridInput: false,
        defaultRetention: 'ephemeral',
        cursorSpeed: 'normal',
      },
    });
  });
  it('keeps Live policies global and the parent switch independent', () => {
    const live = {
      screenPlanner: true,
      provider: 'openai-realtime',
      realtimeModel: 'custom-v1',
      visionModel: 'gpt-6-luna',
    };
    const liveDesktop = {
      enabled: true,
      vision: true,
      control: true,
      hybridInput: true,
      defaultRetention: 'record',
      cursorSpeed: 'instant',
    };
    const empty = parsePoConfig('', '/c.yaml');
    for (const policy of [{ voice: { live } }, { computerUse: { enabled: false, liveDesktop } }]) {
      const parsed = parsePoConfig(JSON.stringify(policy), '/c.yaml');
      expect(mergePoConfigs(parsed, empty)).toMatchObject(policy);
      expect(() => mergePoConfigs(empty, parsed)).toThrow('global-only');
    }
    expect(configScopeOf(['voice', 'live', 'provider'])).toBe('host');
    expect(configScopeOf(['computerUse', 'liveDesktop', 'control'])).toBe('host');
  });
  it.each([
    ['voice.live', 'screenPlanner: yes'],
    ['voice.live', 'provider: bogus'],
    ['voice.live', 'visionModel: bogus'],
    ['voice.live', 'realtimeModel: bad model'],
    ['computerUse.liveDesktop', 'control: yes'],
    ['computerUse.liveDesktop', 'cursorSpeed: rapid'],
    ['computerUse.liveDesktop', 'defaultRetention: always'],
    ['computerUse.liveDesktop', 'typo: true'],
  ])('rejects invalid %s policy %s', (path, field) => {
    const [root, key] = path.split('.');
    expect(() => parsePoConfig(`${root}:\n  ${key}:\n    ${field}`, '/c.yaml')).toThrow(path);
  });

  it('keeps live conversation settings global only', () => {
    expect(() =>
      mergePoConfigs({ projectTrust: 'ask' }, { projectTrust: 'ask', voice: { live: { voice: 'cove' } } }),
    ).toThrow('voice.live is global-only');
    const merged = mergePoConfigs(
      { projectTrust: 'ask', voice: { live: { voice: 'sol', model: 'gpt-live-1-codex' } } },
      { projectTrust: 'ask', voice: { language: 'en' } },
    );
    expect(merged.voice?.live).toEqual({ voice: 'sol', model: 'gpt-live-1-codex' });
    expect(configScopeOf(['voice', 'live'])).toBe('host');
    expect(configScopeOf(['voice', 'live', 'voice'])).toBe('host');
    expect(configScopeOf(['voice', 'live', 'model'])).toBe('host');
  });

  it('parses voice.live with an exact voice list and a bounded model id', () => {
    expect(
      parsePoConfig('voice:\n  live:\n    voice: cove\n    model: gpt-live-1-codex\n', '/c.yaml').voice?.live,
    ).toEqual({ ...liveDefaults, voice: 'cove', model: 'gpt-live-1-codex' });
    expect(() => parsePoConfig('voice:\n  live:\n    voice: alloy\n', '/c.yaml')).toThrow(
      'requires voice.live.voice to be one of',
    );
    expect(() => parsePoConfig('voice:\n  live:\n    model: "bad model"\n', '/c.yaml')).toThrow(
      'requires voice.live.model',
    );
    expect(() => parsePoConfig(`voice:\n  live:\n    model: ${'a'.repeat(65)}\n`, '/c.yaml')).toThrow(
      'requires voice.live.model',
    );
    expect(() => parsePoConfig('voice:\n  live:\n    speed: 2\n', '/c.yaml')).toThrow(
      'unsupported voice.live field(s): speed',
    );
  });

  it('still loads a config with the retired Live orchestrator, valid or not, and ignores it', () => {
    for (const orchestrator of ['model: openai-codex/gpt-6-luna\n      thinking: medium', 'thinking: lots'])
      expect(
        parsePoConfig(`voice:\n  live:\n    voice: cove\n    orchestrator:\n      ${orchestrator}\n`, '/c.yaml').voice
          ?.live,
      ).toEqual({ ...liveDefaults, voice: 'cove' });
    expect(configScopeOf(['voice', 'live', 'orchestrator', 'model'])).toBe('host');
  });

  it('parses and resolves voice mode with legacy as the omission default', () => {
    expect(resolveVoiceConfig(parsePoConfig('', '/config.yaml').voice ?? {}).mode).toBe('legacy');
    expect(parsePoConfig('voice:\n  mode: live\n', '/config.yaml').voice?.mode).toBe('live');
    expect(resolveVoiceConfig({ mode: 'live' }).mode).toBe('live');
    expect(() => parsePoConfig('voice:\n  mode: realtime\n', '/config.yaml')).toThrow(
      'requires voice.mode to be one of: legacy, live',
    );
  });

  it('keeps profile memory automation off by default and global-only', () => {
    expect(parsePoConfig('', '/config.yaml').profileMemory?.automatic).toBeUndefined();
    expect(parsePoConfig('profileMemory:\n  automatic: true\n', '/config.yaml').profileMemory?.automatic).toBe(true);
    expect(() => parsePoConfig('profileMemory:\n  typo: true\n', '/config.yaml')).toThrow(
      'unsupported profileMemory field(s): typo',
    );
    expect(configScopeOf(['profileMemory', 'automatic'])).toBe('host');
    expect(() =>
      mergePoConfigs({ projectTrust: 'ask' }, { projectTrust: 'ask', profileMemory: { automatic: true } }),
    ).toThrow('global-only');
  });

  it('parses computer use as an explicit opt-in', () => {
    expect(parsePoConfig('', '/config.yaml').computerUse?.enabled).toBeUndefined();
    expect(parsePoConfig('computerUse:\n  enabled: true\n', '/config.yaml').computerUse?.enabled).toBe(true);
    expect(() => parsePoConfig('computerUse:\n  typo: true\n', '/config.yaml')).toThrow(
      'unsupported computerUse field(s): typo',
    );
  });

  it('answers for a key it has never heard of, leaving rejection to the parser', () => {
    // The parser reports an unsupported key far better than a scope lookup can,
    // so this must not be the thing that refuses it first.
    expect(configScopeOf(['nonsense'])).toBe('both');
    expect(configScopeOf([])).toBe('both');
  });
});

describe('repository workspace declarations', () => {
  it('ignores personal declarations and preserves omitted versus empty repository lists', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'workspaces: [{name: Personal}]\n');
    const omitted = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });
    expect(omitted.effective.workspaces).toBeUndefined();
    expect(omitted.originOf(['workspaces'])).toBe('default');
    expect(configScopeOf(['workspaces'])).toBe('repository');
    expect(configScopeOf(['workspaces', '0', 'instructions'])).toBe('repository');

    writeRepository(repo, 'workspaces: []\n');
    const empty = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });
    expect(empty.valueAt(['workspaces'])).toEqual([]);
    expect(empty.originOf(['workspaces'])).toBe('repository');
    expect(empty.repositoryFile.keys).toEqual(['workspaces']);

    writeRepository(repo, 'workspaces: [{name: Review, instructions: Check tests}]\n');
    const declared = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });
    expect(declared.effective.workspaces).toEqual([{ name: 'Review', instructions: 'Check tests' }]);
    expect(declared.originOf(['workspaces'])).toBe('repository');
  });
});

describe('repository artifact parent', () => {
  it('is repository-only and validated', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'artifacts:\n  parent: .po/global\n');
    expect(
      (await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }))
        .effective.artifacts,
    ).toBeUndefined();
    expect(configScopeOf(['artifacts', 'parent'])).toBe('repository');
    writeRepository(repo, 'artifacts:\n  parent: .po/tmp/artifacts\n');
    expect(
      (await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }))
        .effective.artifacts,
    ).toEqual({ parent: '.po/tmp/artifacts' });
    for (const bad of ['/abs', '../x', 'a/../b', 'a//b'])
      await expect(async () => {
        writeRepository(repo, `artifacts:\n  parent: ${bad}\n`);
        await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined });
      }).rejects.toThrow('artifacts.parent');
  });
});

describe('canvas directory', () => {
  it('reads from either file, lets the repository win and rejects escapes', async () => {
    const { home, repo } = workspace();
    expect(configScopeOf(['canvas', 'directory'])).toBe('both');
    writeGlobal(home, 'canvas:\n  directory: artifact:boards/\n');
    expect(
      (await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }))
        .effective.canvas,
    ).toEqual({ directory: 'artifact:boards/' });
    writeRepository(repo, 'canvas:\n  directory: docs/canvas\n');
    expect(
      (await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }))
        .effective.canvas,
    ).toEqual({ directory: 'docs/canvas' });
    for (const bad of ['/abs', '../x', 'a/../b', 'artifact:../x', 'artifact:'])
      await expect(async () => {
        writeRepository(repo, `canvas:\n  directory: ${JSON.stringify(bad)}\n`);
        await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined });
      }).rejects.toThrow('canvas.directory');
  });
});

describe('reading the two files apart', () => {
  it('reports the repository as the origin of a key it overrides', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'modes:\n  planning:\n    main:\n      model: openai/from-global\n');
    writeRepository(repo, 'modes:\n  planning:\n    main:\n      model: openai/from-repository\n');

    const layers = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(layers.valueAt(['modes', 'planning', 'main', 'model'])).toBe('openai/from-repository');
    expect(layers.originOf(['modes', 'planning', 'main', 'model'])).toBe('repository');
  });

  it('reports the global file when only it sets the key', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'modes:\n  planning:\n    main:\n      model: openai/from-global\n');

    const layers = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(layers.originOf(['modes', 'planning', 'main', 'model'])).toBe('host');
    expect(layers.repositoryFile.exists).toBe(false);
  });

  it('reports a default when neither file sets the key', async () => {
    const { home, repo } = workspace();

    const layers = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(layers.originOf(['modes', 'planning', 'main', 'model'])).toBe('default');
    expect(layers.valueAt(['modes', 'planning', 'main', 'model'])).toBeUndefined();
  });

  it('never names a file whose value the merge discards', async () => {
    // A repository editor block parses fine and is then dropped by the merge.
    // Reporting it as the origin is the exact confusion this exists to remove.
    const { home, repo } = workspace();
    writeGlobal(home, 'editor:\n  command: vi {file}\n');
    writeRepository(repo, 'editor:\n  command: nano {file}\n');

    const layers = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(layers.valueAt(['editor', 'command'])).toBe('vi {file}');
    expect(layers.originOf(['editor', 'command'])).toBe('host');
  });

  it('tells a key the file set from one the parser defaulted', async () => {
    // An absent file reads as `{ projectTrust: 'ask' }` and the parser always
    // returns all five root keys, so the parsed object cannot answer this.
    const { home, repo } = workspace();
    writeRepository(repo, 'projectTrust: ask\n');

    const layers = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(layers.originOf(['projectTrust'])).toBe('repository');
    expect(
      (
        await readPoConfigLayers(testFs, repo, ioContext, {
          path,
          homeDirectory: workspace().home,
          environment: undefined,
        })
      ).globalFile.keys,
    ).toEqual([]);
  });

  it('carries a hash of each file, so a writer can prove which bytes it read', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'editor:\n  command: vi {file}\n');

    const first = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });
    writeGlobal(home, 'editor:\n  command: nano {file}\n');
    const second = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });

    expect(first.globalFile.hash).not.toBe('');
    expect(second.globalFile.hash).not.toBe(first.globalFile.hash);
    expect(second.repositoryFile.hash).toBe('');
  });
});

describe('the raw key walk', () => {
  it('lists the leaves a document sets and nothing else', () => {
    expect(configLeafKeys({ modes: { planning: { main: { model: 'a/b' } } } })).toEqual(['modes.planning.main.model']);
  });

  it('treats a list as a leaf, because a list is replaced whole', () => {
    expect(configLeafKeys({ voice: { autoCapture: { startPhrases: ['go', 'start'] } } })).toEqual([
      'voice.autoCapture.startPhrases',
    ]);
  });

  it('reports an empty record as set, because the file did write it', () => {
    expect(configLeafKeys({ voice: {} })).toEqual(['voice']);
  });
});

describe('writing to the repository file', () => {
  it('creates a committed file the rest of the team can read', async () => {
    // The global file is private in the user's home; the repository file is
    // checked into git, and a 0600 file in a working tree is wrong in a way
    // nobody notices until someone else clones.
    const { repo } = workspace();
    fs.rmSync(path.join(repo, '.po'), { recursive: true });
    const filePath = path.join(repo, '.po', 'config.yaml');

    await setPoConfigValueAsync(testFs, filePath, ['modes', 'planning', 'main', 'model'], 'openai/x', ioContext, {
      path,
      scope: 'repository',
    });

    expect(fs.statSync(filePath).mode & 0o777).toBe(0o644);
    expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o755);
  });

  it('keeps the global file private', async () => {
    const { home } = workspace();
    fs.rmSync(path.join(home, '.po'), { recursive: true });
    const filePath = path.join(home, '.po', 'config.yaml');

    await setPoConfigValueAsync(testFs, filePath, ['editor', 'command'], 'vi {file}', ioContext, { path });

    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
  });

  it('round-trips a repository override and its removal', async () => {
    const { home, repo } = workspace();
    writeGlobal(home, 'modes:\n  planning:\n    main:\n      model: openai/from-global\n');
    const filePath = path.join(repo, '.po', 'config.yaml');
    const keyPath = ['modes', 'planning', 'main', 'model'];

    await setPoConfigValueAsync(testFs, filePath, keyPath, 'openai/from-repository', ioContext, {
      path,
      scope: 'repository',
    });
    expect(
      (
        await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined })
      ).originOf(keyPath),
    ).toBe('repository');

    await unsetPoConfigValueAsync(testFs, filePath, keyPath, ioContext, { path, scope: 'repository' });
    const cleared = await readPoConfigLayers(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: undefined,
    });
    expect(cleared.originOf(keyPath)).toBe('host');
    expect(cleared.valueAt(keyPath)).toBe('openai/from-global');
    // Pruning matters here: an empty `modes.planning` block is not valid config,
    // so the ancestors have to go with the key rather than be left behind.
    expect(cleared.repositoryFile.keys).toEqual([]);
    expect(fs.readFileSync(filePath, 'utf8')).not.toContain('modes');
  });
});

describe("a session rooted at Po's home", () => {
  it('reads the home config once, as the global layer, so global-only keys stay legal', async () => {
    const { home } = workspace();
    writeGlobal(home, 'voice:\n  mode: live\n');

    expect(
      (await readPoConfig(testFs, home, ioContext, { path, homeDirectory: home, environment: {} })).voice?.mode,
    ).toBe('live');
    expect(
      (await readPoConfig(testFs, home, ioContext, { path, homeDirectory: home, environment: {} })).voice?.mode,
    ).toBe('live');
    expect(
      (await readPoConfigLenient(testFs, home, ioContext, { path, homeDirectory: home, environment: {} })).config.voice
        ?.mode,
    ).toBe('live');
    const layers = await readPoConfigLayers(testFs, home, ioContext, { path, homeDirectory: home, environment: {} });
    expect(layers.repositoryFile.exists).toBe(false);
    expect(layers.originOf(['voice', 'mode'])).toBe('host');
    expect(poConfigCandidates('presets.yaml', home, home, undefined, path)).toEqual([
      { filePath: path.join(home, '.po', 'presets.yaml'), baseDirectory: path.join(home, '.po') },
    ]);
  });
});
