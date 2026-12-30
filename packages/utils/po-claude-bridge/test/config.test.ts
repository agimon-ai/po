import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { loadConfig } from '../config.js';
import { nodeHost } from './node-host.js';

let fakeHome: string;
let projectDir: string;
let projectConfigPath: string;

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'cb-home-'));
  projectDir = mkdtempSync(join(tmpdir(), 'cb-proj-'));
  projectConfigPath = join(projectDir, '.pi', 'claude-bridge.json');
});

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeGlobalConfig(config: unknown) {
  const dir = join(fakeHome, '.pi', 'agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'claude-bridge.json'), JSON.stringify(config));
}

function writeProjectConfig(config: unknown) {
  mkdirSync(join(projectDir, '.pi'), { recursive: true });
  writeFileSync(projectConfigPath, JSON.stringify(config));
}

describe('loadConfig', () => {
  test('returns empty sections when no files exist', () => {
    expect(loadConfig(projectDir, nodeHost, fakeHome)).toEqual({ askClaude: {}, provider: {} });
  });

  test('reads the global config', () => {
    writeGlobalConfig({
      askClaude: { defaultMode: 'none' },
      provider: { plan: 'max' },
    });
    const config = loadConfig(projectDir, nodeHost, fakeHome);
    expect(config.askClaude?.defaultMode).toBe('none');
    expect(config.provider?.plan).toBe('max');
  });

  test('project config overrides global per key and replaces settingSources with an explicit empty array', () => {
    writeGlobalConfig({
      askClaude: { defaultMode: 'none', allowFullMode: false },
      provider: { plan: 'max', settingSources: ['user', 'local'] },
    });
    writeProjectConfig({ askClaude: { defaultMode: 'read' }, provider: { settingSources: [] } });
    expect(loadConfig(projectDir, nodeHost, fakeHome)).toEqual({
      askClaude: { defaultMode: 'read', allowFullMode: false },
      provider: { plan: 'max', settingSources: [] },
    });
  });

  test('disables AskClaude for contradictory merged permissions', () => {
    const warn = vi.fn();
    writeGlobalConfig({ askClaude: { enabled: true, allowFullMode: false }, provider: { plan: 'max' } });
    writeProjectConfig({ askClaude: { defaultMode: 'full' } });
    expect(loadConfig(projectDir, nodeHost, fakeHome, { warn })).toEqual({
      askClaude: { enabled: false, defaultMode: 'full', allowFullMode: false },
      provider: { plan: 'max' },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `claude-bridge: invalid config ${projectConfigPath} (askClaude.defaultMode / askClaude.allowFullMode)`,
    );
  });

  test.each(['{"secret-syntax"', 'null', '[]', '42', '"secret-root"'])(
    'disables AskClaude and keeps valid provider settings for malformed file %s',
    (text) => {
      const warn = vi.fn();
      mkdirSync(join(projectDir, '.pi'), { recursive: true });
      writeFileSync(projectConfigPath, text);
      writeGlobalConfig({ askClaude: { enabled: true }, provider: { plan: 'max' } });
      expect(loadConfig(projectDir, nodeHost, fakeHome, { warn })).toEqual({
        askClaude: { enabled: false },
        provider: { plan: 'max' },
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(`claude-bridge: invalid config ${projectConfigPath}`);
    },
  );

  test('disables AskClaude for an unreadable config path', () => {
    const warn = vi.fn();
    mkdirSync(projectConfigPath, { recursive: true });
    expect(loadConfig(projectDir, nodeHost, fakeHome, { warn })).toEqual({
      askClaude: { enabled: false },
      provider: {},
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(`claude-bridge: invalid config ${projectConfigPath}`);
  });

  test('drops malformed optional fields, preserves valid siblings, and warns with known paths only', () => {
    const warn = vi.fn();
    writeGlobalConfig({ provider: { plan: 'pro', settingSources: ['project'] } });
    writeProjectConfig({
      askClaude: { label: ['secret-label'], defaultIsolated: false },
      provider: {
        plan: 'secret-plan',
        settingSources: ['local', 'secret-source'],
        strictMcpConfig: false,
        appendSystemPrompt: 'secret-append',
        'secret-unknown': true,
      },
    });
    expect(loadConfig(projectDir, nodeHost, fakeHome, { warn })).toEqual({
      askClaude: { defaultIsolated: false },
      provider: { plan: 'pro', settingSources: ['project'], strictMcpConfig: false },
    });
    expect(warn).toHaveBeenCalledTimes(4);
    for (const field of [
      'askClaude.label',
      'provider.appendSystemPrompt',
      'provider.plan',
      'provider.settingSources',
    ]) {
      expect(warn).toHaveBeenCalledWith(`claude-bridge: invalid config ${projectConfigPath} (${field})`);
    }
  });

  test.each([
    [null, 'askClaude'],
    [[], 'askClaude'],
    [{ enabled: 'secret-enabled' }, 'askClaude.enabled'],
    [{ allowFullMode: 'secret-permission' }, 'askClaude.allowFullMode'],
    [{ defaultMode: 'secret-mode' }, 'askClaude.defaultMode'],
  ])('disables AskClaude for invalid permissions at %j, even with a valid project override', (askClaude, field) => {
    const warn = vi.fn();
    writeGlobalConfig({ askClaude, provider: { plan: 'pro' } });
    writeProjectConfig({ askClaude: { enabled: true, allowFullMode: true, defaultMode: 'read' } });
    expect(loadConfig(projectDir, nodeHost, fakeHome, { warn })).toEqual({
      askClaude: { enabled: false, allowFullMode: true, defaultMode: 'read' },
      provider: { plan: 'pro' },
    });
    const globalPath = join(fakeHome, '.pi', 'agent', 'claude-bridge.json');
    expect(warn).toHaveBeenCalledExactlyOnceWith(`claude-bridge: invalid config ${globalPath} (${field})`);
  });
});
