import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyProjectTrust,
  loadPoConfig,
  loadPoConfigLenient,
  readTrustedWorkspaces,
  trustedWorkspacesPath,
  writeTrustedWorkspaces,
} from '../../src/exports/projectTrust';

describe('Po Pi project trust', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-project-trust-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps Pi project trust prompts when config is missing', async () => {
    const config = await loadPoConfig(root);
    expect(config).toEqual({ projectTrust: 'ask' });
    expect(applyProjectTrust([], config)).toEqual([]);
  });

  it('pre-approves new repository folders when configured', async () => {
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'projectTrust: always\n');

    const config = await loadPoConfig(root);
    expect(config).toEqual({ projectTrust: 'always' });
    expect(applyProjectTrust(['--thinking', 'low'], config)).toEqual(['--approve', '--thinking', 'low']);
  });

  it('supports explicit distrust and preserves command-line overrides', () => {
    expect(applyProjectTrust(['--model', 'test'], { projectTrust: 'never' })).toEqual([
      '--no-approve',
      '--model',
      'test',
    ]);
    expect(applyProjectTrust(['--no-approve'], { projectTrust: 'always' })).toEqual(['--no-approve']);
    expect(applyProjectTrust(['--approve'], { projectTrust: 'never' })).toEqual(['--approve']);
  });

  it.each(['sometimes', 'null'])('rejects unsupported project trust value %s', async (value) => {
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), `projectTrust: ${value}\n`);

    await expect(loadPoConfig(root)).rejects.toThrow('projectTrust must be ask, always, or never');
  });

  it('loads config leniently and surfaces unknown keys as diagnostics', async () => {
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'projectTrust: always\nunknownOption: true\n');

    const result = await loadPoConfigLenient(root);
    expect(result.config).toEqual({ projectTrust: 'always' });
    expect(result.diagnostics).toEqual([expect.objectContaining({ path: 'unknownOption', kind: 'unknown-key' })]);
  });

  it('handles missing, malformed, and non-array trusted workspaces records safely', async () => {
    expect(await readTrustedWorkspaces(root)).toBeUndefined();

    const file = trustedWorkspacesPath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not-json');
    expect(await readTrustedWorkspaces(root)).toEqual(new Set());

    fs.writeFileSync(file, JSON.stringify({ roots: 'invalid' }));
    expect(await readTrustedWorkspaces(root)).toEqual(new Set());

    fs.writeFileSync(file, JSON.stringify({ roots: ['/b', 42, '/a', null] }));
    expect(await readTrustedWorkspaces(root)).toEqual(new Set(['/a', '/b']));
  });

  it('deduplicates and sorts written trusted workspace roots', async () => {
    await writeTrustedWorkspaces(root, ['/repo-b', '/repo-a', '/repo-b']);
    const saved = JSON.parse(fs.readFileSync(trustedWorkspacesPath(root), 'utf8'));
    expect(saved).toEqual({ roots: ['/repo-a', '/repo-b'] });
    expect(await readTrustedWorkspaces(root)).toEqual(new Set(['/repo-a', '/repo-b']));
  });
});
