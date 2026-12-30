import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEditPresence } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { observePresence } from '../../../src/services/editPresence';
import type { PresenceAgent } from '../../../src/services/editPresence/type';
import { createFileSystemPresenceFiles } from '../../../src/services/fileSystemPresenceFiles';

const platform = createNodePlatform();
const nativePath = platform.path;
const hostCrypto = platform.hostCrypto;

let cwd: string;

const files = () => createFileSystemPresenceFiles(createNodePlatform({ homeDirectory: cwd }).env(cwd));
const agent = (key: string): PresenceAgent => ({ key, label: () => key, contact: key, isLive: () => true });
const call = (toolName: string, args: unknown) => ({
  toolName,
  args,
  content: [{ type: 'text' as const, text: 'ok' }],
  isError: false,
  cwd,
});

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-presence-')));
  fs.writeFileSync(path.join(cwd, 'f.ts'), 'one\n');
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('createFileSystemPresenceFiles', () => {
  it('knows a file from a directory and from nothing', async () => {
    expect(await files().isFile(path.join(cwd, 'f.ts'))).toBe(true);
    expect(await files().isFile(cwd)).toBe(false);
    expect(await files().isFile(path.join(cwd, 'absent.ts'))).toBe(false);
  });

  it('resolves a link to the file it names, and nothing for a file that is not there', async () => {
    fs.symlinkSync(path.join(cwd, 'f.ts'), path.join(cwd, 'alias.ts'));
    expect(await files().realpath(path.join(cwd, 'alias.ts'))).toBe(path.join(cwd, 'f.ts'));
    expect(await files().realpath(path.join(cwd, 'absent.ts'))).toBeUndefined();
  });

  it('reads the bytes of a file, and nothing for one it cannot read', async () => {
    expect(new TextDecoder().decode(await files().read(path.join(cwd, 'f.ts')))).toBe('one\n');
    expect(await files().read(path.join(cwd, 'absent.ts'))).toBeUndefined();
    expect(await files().read(cwd)).toBeUndefined();
  });

  it('lets presence note another live editor through the host file system', async () => {
    const ledger = createEditPresence();
    await observePresence(nativePath, hostCrypto, ledger, agent('a'), call('edit', { path: 'f.ts' }), 0, files());
    const result = await observePresence(
      nativePath,
      hostCrypto,
      ledger,
      agent('b'),
      call('read', { path: 'f.ts' }),
      3 * 60_000,
      files(),
    );
    expect(result?.at(-1)).toMatchObject({ text: expect.stringContaining('- f.ts: a, 3m ago, file unchanged') });
    fs.writeFileSync(path.join(cwd, 'f.ts'), 'two\n');
    const changed = await observePresence(
      nativePath,
      hostCrypto,
      ledger,
      agent('b'),
      call('read', { path: 'f.ts' }),
      3 * 60_000,
      files(),
    );
    expect(changed?.at(-1)).toMatchObject({ text: expect.stringContaining('file changed since their edit') });
  });
});
