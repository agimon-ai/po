import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readPoConfigLenient } from '../src/services/config';
import { mergeLenientLayers } from '../src/services/config/core';
import {
  configLayersOf,
  configScopeOf,
  isSessionConfigKey,
  mergePoConfigs,
  mergePoConfigsLenient,
  mergeGlobalConfigLayer,
  parsePoConfig,
} from '../src/services/configPolicy';
import type { ConfigDiagnostic } from '../src/types/config';
import { testFs, ioContext } from './testFs';

const HOST = '/home/me/.po/config.yaml';
const REPO = '/repo/.po/config.yaml';

describe('config layers per key', () => {
  it('lets every layer set models.defaultTier but keeps the rest of models off global and session', () => {
    expect(configLayersOf(['models', 'defaultTier'])).toEqual(['global', 'host', 'workspace', 'session']);
    for (const key of ['tiers', 'default', 'pinned', 'thinking'])
      expect(configLayersOf(['models', key]), key).toEqual(['host', 'workspace']);
    expect(configScopeOf(['models', 'defaultTier'])).toBe('both');
  });

  it('keeps host-only, workspace-only and trust-gated keys where they were', () => {
    for (const key of ['server', 'providers.packages', 'web.port', 'voice.autoCapture.model', 'wake.planner.model'])
      expect(configLayersOf(key.split('.')), key).toEqual(['host']);
    for (const key of ['projectTrust', 'workspaces', 'artifacts.parent'])
      expect(configLayersOf(key.split('.')), key).toEqual(['workspace']);
    expect(configLayersOf(['review', 'features', 'code', 'models'])).toEqual(['host', 'workspace']);
    expect(configScopeOf(['wake'])).toBe('host');
  });

  it('allows session overrides only on the model and reasoning allowlist', () => {
    for (const key of [
      'models.defaultTier',
      'modes.planning.main.model',
      'modes.planning.subagents.thinking',
      'modes.autocompact.model',
      'subagents.model',
      'subagents.agents.po-scout.thinking',
      'notifications.idleCheckModel',
      'voice.language',
    ]) {
      expect(isSessionConfigKey(key.split('.')), key).toBe(true);
      expect(configLayersOf(key.split('.')), key).toContain('session');
    }
    for (const key of [
      'models.tiers',
      'review.features.code.models',
      'subagents',
      'notifications.idleCheck',
      'wake.planner.model',
    ])
      expect(isSessionConfigKey(key.split('.')), key).toBe(false);
  });

  it('reads models.defaultTier from the global layer beneath the host', () => {
    const merged = mergeGlobalConfigLayer({ models: { defaultTier: 'fast', default: 'a/b' } }, { web: {} });
    expect(merged).toEqual({ models: { defaultTier: 'fast' }, web: {} });
    expect(mergeGlobalConfigLayer({ models: { defaultTier: 'fast' } }, { models: { defaultTier: 'strong' } })).toEqual({
      models: { defaultTier: 'strong' },
    });
  });
});

describe('wake config', () => {
  it('reads planner and evaluator choices with tiers or provider models', () => {
    const config = parsePoConfig(
      [
        'wake:',
        '  planner:',
        '    model: fast',
        '    thinkingLevel: low',
        '  evaluator:',
        '    models: [standard, "a/b:high"]',
        '    enabled: true',
        '    steeringPacketEnabled: false',
        '    maxTurns: 4',
        '    timeoutMs: 60000',
        '',
      ].join('\n'),
      HOST,
    );
    expect(config.wake).toEqual({
      planner: { model: 'fast', thinkingLevel: 'low' },
      evaluator: {
        models: ['standard', 'a/b:high'],
        enabled: true,
        steeringPacketEnabled: false,
        maxTurns: 4,
        timeoutMs: 60000,
      },
    });
  });

  it('rejects bad wake values strictly and drops only them leniently', () => {
    for (const yaml of [
      'wake: {planner: {model: sonnet}}',
      'wake: {evaluator: {models: []}}',
      'wake: {evaluator: {models: [fast, fast]}}',
      'wake: {evaluator: {maxTurns: 99}}',
      'wake: {evaluator: {timeoutMs: 10}}',
      'wake: {planner: {extra: 1}}',
    ])
      expect(() => parsePoConfig(yaml, HOST), yaml).toThrow();
    const { config, diagnostics } = parsePoConfig('wake: {planner: {model: sonnet, thinkingLevel: high}}', HOST, {
      lenient: true,
    });
    expect(config.wake).toEqual({ planner: { thinkingLevel: 'high' } });
    expect(diagnostics).toEqual([expect.objectContaining({ path: 'wake.planner.model', kind: 'invalid-value' })]);
  });

  it('is host-only: a repository declaration throws strictly and is dropped leniently', () => {
    const host = parsePoConfig('wake: {planner: {model: fast}}', HOST);
    const repo = parsePoConfig('wake: {planner: {model: strong}}', REPO);
    expect(() => mergePoConfigs(host, repo)).toThrow(/wake is host-only/);
    const diagnostics: ConfigDiagnostic[] = [];
    expect(mergePoConfigsLenient(host, repo, diagnostics, REPO).wake).toEqual({ planner: { model: 'fast' } });
    expect(diagnostics).toEqual([expect.objectContaining({ filePath: REPO, path: 'wake', kind: 'scope' })]);
  });
});

describe('lenient cross-file merge', () => {
  it('drops every host-only repository key with a scope diagnostic and keeps the rest', () => {
    const host = parsePoConfig('projectTrust: ask\n', HOST);
    const repoText =
      'server: {watchPackages: true}\nweb: {port: 1234, backdrop: none}\nproviders: {packages: [x]}\nprojectTrust: always\n';
    const repo = parsePoConfig(repoText, REPO);
    expect(() => mergePoConfigs(host, repo)).toThrow(/host-only/);
    const result = mergeLenientLayers({ config: host, diagnostics: [] }, { config: repo, diagnostics: [] }, {}, REPO);
    expect(result.config.projectTrust).toBe('always');
    expect(result.config.web).toEqual({ backdrop: 'none' });
    expect(result.config.providers).toBeUndefined();
    expect(result.diagnostics.map(({ path, kind, filePath }) => [path, kind, filePath])).toEqual([
      ['server', 'scope', REPO],
      ['web.port', 'scope', REPO],
      ['providers', 'scope', REPO],
    ]);
  });
});

describe('loadPoConfigLenient', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports unknown keys, invalid values and scope violations together and still loads the rest', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-lenient-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.po', 'config.yaml'),
      'futureRoot: 1\nmodels: {defaultTier: huge, default: a/b}\n',
    );
    fs.writeFileSync(path.join(repo, '.po', 'config.yaml'), 'runner: {maxHeavyJobs: 2}\nprojectTrust: always\n');
    const { config, diagnostics } = await readPoConfigLenient(testFs, repo, ioContext, {
      path,
      homeDirectory: home,
      environment: {},
    });
    expect(config.models).toEqual({ default: 'a/b' });
    expect(config.projectTrust).toBe('always');
    expect(config.runner).toBeUndefined();
    expect(diagnostics.map(({ path, kind }) => [path, kind])).toEqual([
      ['futureRoot', 'unknown-key'],
      ['models.defaultTier', 'invalid-value'],
      ['runner', 'scope'],
    ]);
  });
});
