import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { followedFileInfo } from '../../../src/services/followedFileInfo';

let root: string;

const info = (target: string) => followedFileInfo(createNodePlatform({ homeDirectory: root }).env(root), target);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-followed-')));
  fs.writeFileSync(path.join(root, 'a.txt'), 'content');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('followedFileInfo', () => {
  it('describes a regular file by its own size and modification time', async () => {
    const result = await info(path.join(root, 'a.txt'));
    expect(result).toMatchObject({ ok: true, value: { kind: 'file', size: 7 } });
    expect(result.ok && result.value.mtimeMs).toBe(fs.statSync(path.join(root, 'a.txt')).mtimeMs);
  });

  it('describes what a link names, as a stat call would, not the link itself', async () => {
    fs.symlinkSync(path.join(root, 'a.txt'), path.join(root, 'alias.txt'));
    fs.symlinkSync(root, path.join(root, 'loop'), 'dir');
    expect(await info(path.join(root, 'alias.txt'))).toMatchObject({ ok: true, value: { kind: 'file', size: 7 } });
    expect(await info(path.join(root, 'loop'))).toMatchObject({ ok: true, value: { kind: 'directory' } });
  });

  it('reports a missing file and a dangling link as not found', async () => {
    fs.symlinkSync(path.join(root, 'absent.txt'), path.join(root, 'dangling'));
    expect(await info(path.join(root, 'absent.txt'))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await info(path.join(root, 'dangling'))).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('reports a path through a file as not a directory rather than hiding the failure', async () => {
    expect(await info(path.join(root, 'a.txt', 'below'))).toMatchObject({
      ok: false,
      error: { code: 'not_directory' },
    });
  });
});
