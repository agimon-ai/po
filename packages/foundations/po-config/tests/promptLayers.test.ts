import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { ModelPromptConflictError } from '@agimon-ai/po-core/modelPrompts';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createHostConfigService, createWorkspaceConfigService } from '../src/services/config';
import { configScopeOf, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';
import { createPromptLayers } from '../src/services/promptLayers';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(hostText?: string, workspaceText?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'po-prompt-layers-'));
  dirs.push(dir);
  const homeDirectory = join(dir, 'home');
  const workspaceRoot = join(dir, 'repo');
  mkdirSync(join(homeDirectory, '.po'), { recursive: true });
  mkdirSync(join(workspaceRoot, '.po'), { recursive: true });
  if (hostText !== undefined) writeFileSync(join(homeDirectory, '.po', 'config.yaml'), hostText);
  if (workspaceText !== undefined) writeFileSync(join(workspaceRoot, '.po', 'config.yaml'), workspaceText);
  const fs = createNodePlatform().env(dir);
  const host = createHostConfigService({ path, fs, homeDirectory, environment: {} });
  const workspace = createWorkspaceConfigService({ path, fs, workspaceRoot, homeDirectory, environment: {} });
  const layers = createPromptLayers({
    path,
    fs,
    ioContext: BACKGROUND_CONTEXT,
    host: () => host,
    workspace: () => workspace,
  });
  return { layers, host, workspace, hostFile: host.path, workspaceFile: workspace.path };
}

const PROMPTS =
  'prompts:\n  wake.steering:\n    mode: append\n    template: |\n      Be brief.\n      Second line.\n    baseVersion: 1\n';

describe('prompts config key', () => {
  it('parses prompts in host and repository files and merges workspace models', () => {
    const config = parsePoConfig(PROMPTS, '/repo/.po/config.yaml');
    expect(config.prompts?.['wake.steering']).toEqual({
      mode: 'append',
      template: 'Be brief.\nSecond line.\n',
      baseVersion: 1,
    });
    const lines = parsePoConfig('prompts:\n  a.b:\n    mode: replace\n    template:\n      - one\n      - two\n', 'x');
    expect(lines.prompts?.['a.b']?.template).toBe('one\ntwo');
    const repository = parsePoConfig('models:\n  default: a/b\n', '/repo/.po/config.yaml');
    expect(mergePoConfigs(parsePoConfig('', '/home/.po/config.yaml'), repository).models?.default).toBe('a/b');
  });

  it.each([
    ['prompts:\n  Bad:\n    mode: append\n    template: x\n', /invalid prompts id/u],
    ['prompts:\n  a.b:\n    mode: merge\n    template: x\n', /append or replace/u],
    ['prompts:\n  a.b:\n    mode: append\n    template: ""\n', /non-empty/u],
    ['prompts:\n  a.b:\n    mode: append\n    template: x\n    baseVersion: 1.5\n', /positive integer/u],
    ['prompts:\n  a.b:\n    mode: append\n    template: x\n    extra: 1\n', /unsupported/u],
  ])('refuses a malformed entry', (text, error) => {
    expect(() => parsePoConfig(text, 'x')).toThrow(error);
  });

  it('is writable in both files and never merged', () => {
    expect(configScopeOf(['prompts', 'x', 'template'])).toBe('both');
    const merged = mergePoConfigs(parsePoConfig(PROMPTS, 'h'), parsePoConfig(PROMPTS, 'r'));
    expect(merged.prompts).toBeUndefined();
  });
});

describe('prompt layers', () => {
  it('reads host and workspace overrides from the raw files', async () => {
    const { layers } = fixture(
      PROMPTS,
      'prompts:\n  voice.correction:\n    mode: replace\n    template: Workspace text.\n',
    );
    const read = await layers.read();
    expect(read.host?.overrides['wake.steering']?.mode).toBe('append');
    expect(read.workspace?.overrides['voice.correction']).toEqual({ mode: 'replace', template: 'Workspace text.' });
    expect(read.host?.hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('writes leaf edits with a block scalar and refuses a stale hash', async () => {
    const { layers, hostFile } = fixture('# keep me\n');
    const before = await layers.read();
    await layers.write(
      'host',
      'wake.steering',
      { mode: 'replace', template: 'Line one.\nLine two.\n', baseVersion: 2 },
      before.host!.hash,
    );
    const text = readFileSync(hostFile, 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('template: |');
    const after = await layers.read();
    expect(after.host?.overrides['wake.steering']).toEqual({
      mode: 'replace',
      template: 'Line one.\nLine two.\n',
      baseVersion: 2,
    });
    expect(after.host?.hash).not.toBe(before.host?.hash);
    await expect(layers.write('host', 'wake.steering', null, before.host!.hash)).rejects.toBeInstanceOf(
      ModelPromptConflictError,
    );
  });

  it('resets by pruning the entry and invalidates the cache on text change', async () => {
    const { layers, workspaceFile } = fixture(undefined, PROMPTS);
    const first = await layers.read();
    await layers.write('workspace', 'wake.steering', null, first.workspace!.hash);
    expect(readFileSync(workspaceFile, 'utf8')).not.toContain('prompts');
    expect((await layers.read()).workspace?.overrides).toEqual({});
    writeFileSync(workspaceFile, PROMPTS);
    expect((await layers.read()).workspace?.overrides['wake.steering']).toBeDefined();
  });
});
