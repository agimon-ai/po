import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, nodeLocalFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readAccessibleFile as readNode } from '../../../../src/services/fileAccess/accessibleFile';
import { readAccessibleFile as readEdge } from '../../../../src/services/fileAccess/accessibleFile.edge';
import { isInside } from '../../../../src/services/fileAccess/core';
import { virtualFileSystem } from '../../../edge/fixtures/virtualFileSystem';

it('checks drive and UNC roots using the resolving host path semantics', () => {
  expect(isInside('C:\\work', 'C:\\work\\file', path.win32)).toBe(true);
  expect(isInside('C:\\work', 'D:\\work\\file', path.win32)).toBe(false);
  expect(isInside('C:\\work', 'C:\\workspace\\file', path.win32)).toBe(false);
  expect(isInside('\\\\host\\share', '\\\\host\\share\\file', path.win32)).toBe(true);
  expect(isInside('\\\\host\\share', '\\\\host\\other\\file', path.win32)).toBe(false);
});

const MAX_BYTES = 25 * 1024 * 1024;
const BAD_RANGES = ['bytes=99-100', 'bytes=4-2', 'bytes=0-1,3-4', 'invalid', 'bytes=-0'];

async function summary(response: Response) {
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    range: response.headers.get('content-range'),
    length: response.headers.get('content-length'),
    accept: response.headers.get('accept-ranges'),
    cache: response.headers.get('cache-control'),
    sniff: response.headers.get('x-content-type-options'),
    body: Buffer.from(await response.arrayBuffer()).toString('utf8'),
  };
}

describe('readAccessibleFile on a host with only an injected file system', () => {
  // None of these paths exist on the host disk, so a read that skips the injected file system finds nothing.
  const cwd = '/po-virtual/session';
  const files = {
    '/po-virtual/session/README.md': '# Local README',
    '/po-virtual/session/sunset.png': 'png',
    '/po-virtual/session/empty.bin': '',
    '/po-virtual/session/large.bin': 'x',
    '/po-virtual/session/sub/nested.txt': 'nested',
    '/po-virtual/outside.md': 'outside',
  };
  const links = {
    '/po-virtual/session/linked.md': '/po-virtual/outside.md',
    '/po-virtual/session/inside.md': '/po-virtual/session/README.md',
  };
  const sizes = { '/po-virtual/session/large.bin': MAX_BYTES + 1 };
  const roots = [cwd];

  function read(file: string | null, extra: Partial<Parameters<typeof readEdge>[0]> = {}, options = {}) {
    const virtual = virtualFileSystem({ files, links, sizes, ...options });
    return {
      virtual,
      response: readEdge({ hostPath: path.posix, roots, cwd, path: file, filesystem: virtual.fileSystem, ...extra }),
    };
  }

  it('serves a whole file with its media type, a version and no-store caching', async () => {
    const { response } = read('README.md');
    const served = await response;
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('# Local README');
    expect(served.headers.get('content-length')).toBe('14');
    expect(served.headers.get('content-type')).toBe('application/octet-stream');
    expect(served.headers.get('cache-control')).toBe('no-store');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(served.headers.get('accept-ranges')).toBe('bytes');
    expect(served.headers.get('etag')).toMatch(/^"[^"]+"$/u);
    expect((await (await read('sunset.png').response).blob()).type).toBe('image/png');
    expect((await read('sub/nested.txt').response).status).toBe(200);
  });

  it('reads files named by an absolute path and relative paths from the session folder', async () => {
    expect(await (await read('/po-virtual/session/README.md').response).text()).toBe('# Local README');
    expect(await (await read('sub/../README.md').response).text()).toBe('# Local README');
  });

  it('serves byte ranges and pins them to a version', async () => {
    const partial = await read('README.md', { range: 'bytes=2-6' }).response;
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 2-6/14');
    expect(await partial.text()).toBe('Local');
    const suffix = await read('README.md', { range: 'bytes=-6' }).response;
    expect(suffix.headers.get('content-range')).toBe('bytes 8-13/14');
    expect(await suffix.text()).toBe('README');
    const version = partial.headers.get('etag')!;
    expect((await read('README.md', { range: 'bytes=0-0', expectedVersion: version }).response).status).toBe(206);
    const stale = await read('README.md', { range: 'bytes=0-0', expectedVersion: '"old"' }).response;
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe(version);
  });

  it.each(BAD_RANGES)('refuses the range %s with 416 and the file size', async (range) => {
    const refused = await read('README.md', { range }).response;
    expect(refused.status).toBe(416);
    expect(refused.headers.get('content-range')).toBe('bytes */14');
  });

  it('refuses any range of an empty file', async () => {
    const empty = await read('empty.bin', { range: 'bytes=0-0' }).response;
    expect(empty.status).toBe(416);
    expect(empty.headers.get('content-range')).toBe('bytes */0');
    const whole = await read('empty.bin').response;
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe('');
  });

  it('refuses a missing path, a bad path, a folder and a file past the size limit', async () => {
    expect((await read(null).response).status).toBe(400);
    expect((await read('bad\0name').response).status).toBe(400);
    expect((await read('absent.txt').response).status).toBe(404);
    expect((await read('sub').response).status).toBe(404);
    const large = await read('large.bin').response;
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({ error: 'Session file is too large.' });
  });

  it('serves only from open folders, resolving links before it checks them', async () => {
    expect((await read('/po-virtual/outside.md').response).status).toBe(403);
    expect((await read('linked.md').response).status).toBe(403);
    expect(await (await read('inside.md').response).text()).toBe('# Local README');
    const closed = readEdge({
      hostPath: path.posix,
      roots: ['/po-virtual/gone'],
      cwd,
      path: 'README.md',
      filesystem: virtualFileSystem({ files }).fileSystem,
    });
    expect((await closed).status).toBe(403);
  });

  it('answers 412 when the file changes while it is read, and when it shrinks', async () => {
    const virtual = virtualFileSystem({
      files,
      onRead: (file) => virtual.touch(file),
    });
    const changed = await readEdge({
      hostPath: path.posix,
      roots,
      cwd,
      path: 'README.md',
      filesystem: virtual.fileSystem,
    });
    expect(changed.status).toBe(412);
    expect(changed.headers.get('etag')).toBeTruthy();
    const shrunk = await read('README.md', {}, { shortRead: true }).response;
    expect(shrunk.status).toBe(412);
  });

  it('answers 412 when the file is deleted while it is read', async () => {
    const virtual = virtualFileSystem({
      files,
      onRead: (file) => virtual.remove(file),
    });
    const vanished = await readEdge({
      hostPath: path.posix,
      roots,
      cwd,
      path: 'README.md',
      filesystem: virtual.fileSystem,
    });
    expect(vanished.status).toBe(412);
  });

  it('answers 404 when an opened file cannot report its own metadata', async () => {
    expect((await read('README.md', {}, { failInfo: true }).response).status).toBe(404);
  });

  it('refuses to guess a disk when no file system was injected', async () => {
    await expect(readEdge({ hostPath: path.posix, roots, cwd, path: 'README.md' })).rejects.toThrow(
      /session file system/u,
    );
  });

  it('stops with the caller reason when the request is cancelled before or during the read', async () => {
    const early = new AbortController();
    early.abort(new Error('client left'));
    await expect(read('README.md', { signal: early.signal }).response).rejects.toThrow('client left');
    const late = new AbortController();
    const reason = new Error('client left mid-read');
    await expect(
      read('README.md', { signal: late.signal }, { onRead: () => late.abort(reason) }).response,
    ).rejects.toBe(reason);
  });
});

describe('the Node and edge readers answer alike over the same real files', () => {
  let root: string;
  let cwd: string;
  let outside: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-accessible-file-')));
    cwd = path.join(root, 'repo');
    outside = path.join(root, 'secret.md');
    await fs.mkdir(path.join(cwd, 'sub'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'README.md'), '# Local README');
    await fs.writeFile(path.join(cwd, 'sunset.png'), 'png');
    await fs.writeFile(path.join(cwd, 'empty.bin'), '');
    await fs.writeFile(outside, 'outside');
    await fs.symlink(outside, path.join(cwd, 'linked.md'));
    await fs.symlink(path.join(cwd, 'README.md'), path.join(cwd, 'inside.md'));
    await fs.writeFile(path.join(cwd, 'large.bin'), '');
    await fs.truncate(path.join(cwd, 'large.bin'), MAX_BYTES + 1);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const cases: ReadonlyArray<readonly [string, string | null, { range?: string }]> = [
    ['a whole text file', 'README.md', {}],
    ['a rendered media file', 'sunset.png', {}],
    ['a nested file', 'sub/../README.md', {}],
    ['a file reached by a link inside the folder', 'inside.md', {}],
    ['a byte range', 'README.md', { range: 'bytes=2-6' }],
    ['a suffix range', 'README.md', { range: 'bytes=-6' }],
    ['an open-ended range', 'README.md', { range: 'bytes=5-' }],
    ['an empty file', 'empty.bin', {}],
    ['a range of an empty file', 'empty.bin', { range: 'bytes=0-0' }],
    ['a file past the size limit', 'large.bin', {}],
    ['a folder', 'sub', {}],
    ['a missing file', 'absent.txt', {}],
    ['a file outside the open folders', '../secret.md', {}],
    ['a link out of the open folders', 'linked.md', {}],
    ['no path', null, {}],
    ...BAD_RANGES.map((range): readonly [string, string | null, { range?: string }] => [
      `the range ${range}`,
      'README.md',
      { range },
    ]),
  ];

  it.each(cases)('answers %s the same way', async (_name, file, extra) => {
    const input = { roots: [cwd], cwd, path: file, ...extra };
    const node = await summary(await readNode({ hostPath: path, ...input, localFiles: nodeLocalFiles }));
    const edge = await summary(
      await readEdge({ hostPath: path.posix, ...input, filesystem: createNodePlatform().env(cwd) }),
    );
    expect(edge).toEqual(node);
  });

  it('keeps the Node reader on local disk even when a file system is injected', async () => {
    const elsewhere = virtualFileSystem({ files: { [path.join(cwd, 'README.md')]: 'virtual' } });
    const served = await readNode({
      hostPath: path,
      roots: [cwd],
      cwd,
      path: 'README.md',
      filesystem: elsewhere.fileSystem,
      localFiles: nodeLocalFiles,
    });
    expect(await served.text()).toBe('# Local README');
    expect(elsewhere.calls).toEqual([]);
  });
});
