import { describe, expect, it, vi } from 'vitest';

import {
  createWorktreeConfigReader,
  parseWorktreeConfig,
  readWorktreeSparseDefaults,
} from '../../../src/services/worktreeConfig';

const sparse = {
  profilePattern: 'profiles/{profile}.json',
  baseFolders: ['.po', 'docs'],
  excludeFolders: ['private'],
};

describe('worktree configuration', () => {
  it('keeps ordinary setup behavior and has no implicit sparse policy', () => {
    expect(parseWorktreeConfig('')).toEqual({});
    expect(parseWorktreeConfig('setup: pnpm install')).toEqual({ setup: 'pnpm install' });
    expect(parseWorktreeConfig('setup: [pnpm install, "", pnpm build]')).toEqual({
      setup: 'pnpm install && pnpm build',
    });
    expect(parseWorktreeConfig(JSON.stringify({ sparse }))).toEqual({ sparse });
  });

  it('rejects malformed supplied setup and sparse fields rather than treating them as absent', () => {
    for (const value of [
      { setup: null },
      { setup: 1 },
      { setup: ['ok', {}] },
      { sparse: null },
      { sparse: {} },
      { sparse: { ...sparse, profilePattern: '/profiles/{profile}.json' } },
      { sparse: { ...sparse, profilePattern: '../{profile}.json' } },
      { sparse: { ...sparse, baseFolders: ['../docs'] } },
      { sparse: { ...sparse, excludeFolders: ['/private'] } },
      { sparse: { ...sparse, baseFolders: ['private/nested'] } },
      { sparse: { ...sparse, unexpected: true } },
      { sparse: { ...sparse, profilePattern: '.git/{profile}.json' } },
      [],
      'text',
    ])
      expect(() => parseWorktreeConfig(JSON.stringify(value))).toThrow('invalid_request');
    expect(() => parseWorktreeConfig('sparse: [')).toThrow('invalid_request');
    expect(() => parseWorktreeConfig('setup: !unknown command')).toThrow('invalid_request');
    expect(() => parseWorktreeConfig('setup: first\n---\nsetup: second')).toThrow('invalid_request');
  });

  it('prefers metadata.git, including an empty object, and only reads legacy metadata.sparo.profile', () => {
    expect(readWorktreeSparseDefaults({ sparo: { profile: 'legacy', extraFolders: ['docs'] } })).toEqual({
      sparseProfile: 'legacy',
      extraFolders: ['docs'],
    });
    expect(readWorktreeSparseDefaults({ git: {}, sparo: { profile: 'legacy' } })).toEqual({});
    expect(readWorktreeSparseDefaults({ git: { sparseProfile: 'full', extraFolders: [] }, sparo: null })).toEqual({
      sparseProfile: 'full',
      extraFolders: [],
    });
    expect(readWorktreeSparseDefaults({ unrelated: true })).toEqual({});
  });

  it('fails closed on malformed supplied metadata, without legacy fallback', () => {
    for (const git of [
      null,
      [],
      false,
      { sparseProfile: '' },
      { sparseProfile: null },
      { sparseProfile: '../bad' },
      { sparseProfile: '-bad' },
      { sparseProfile: 3 },
      { extraFolders: null },
      { extraFolders: 'docs' },
      { extraFolders: ['/docs'] },
      { extraFolders: ['../docs'] },
      { extraFolders: [5] },
      { extraFolders: undefined },
      { sparseProfile: undefined },
    ]) {
      expect(() => readWorktreeSparseDefaults({ git, sparo: { profile: 'valid' } })).toThrow('invalid_request');
    }
    expect(() => readWorktreeSparseDefaults({ sparo: { profile: null } })).toThrow('invalid_request');
  });

  it('reads once per composition, shares concurrent snapshots, and includes metadata without writing it', async () => {
    const readTextFile = vi.fn().mockResolvedValue('setup: install');
    const readMetadata = vi.fn().mockResolvedValue({ git: { sparseProfile: 'dev' } });
    const read = createWorktreeConfigReader({ readTextFile, readMetadata });
    expect(await Promise.all([read('/repo'), read('/repo')])).toEqual([
      { setup: 'install', defaults: { sparseProfile: 'dev' } },
      { setup: 'install', defaults: { sparseProfile: 'dev' } },
    ]);
    expect(readTextFile).toHaveBeenCalledExactlyOnceWith('/repo/.po/worktree.yaml');
    expect(readMetadata).toHaveBeenCalledOnce();
  });

  it('keeps missing distinct from invalid YAML and unreadable files, including cached failures', async () => {
    for (const code of ['ENOENT', 'not_found']) {
      const missing = createWorktreeConfigReader({
        readTextFile: vi.fn().mockRejectedValue(Object.assign(new Error(), { code })),
      });
      expect(await missing('/repo')).toEqual({});
    }
    const readTextFile = vi.fn().mockResolvedValue('sparse: null');
    const invalid = createWorktreeConfigReader({ readTextFile });
    await expect(invalid('/repo')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(invalid('/repo')).rejects.toMatchObject({ code: 'invalid_request' });
    expect(readTextFile).toHaveBeenCalledOnce();
    const denied = createWorktreeConfigReader({
      readTextFile: vi.fn().mockRejectedValue(Object.assign(new Error(), { code: 'EACCES' })),
    });
    await expect(denied('/repo')).rejects.toMatchObject({ code: 'EACCES' });
  });
});
