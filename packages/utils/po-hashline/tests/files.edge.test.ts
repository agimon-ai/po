import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import * as nodeFiles from '../src/services/files';
import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  isWritableFile,
  resolveInputPath,
  resolveReadInputPath,
} from '../src/services/files/index.edge';

/** The edge host's home, as po-core's edge nodeHost and the Durable Object filesystem lay it out. */
const EDGE_HOME = '/home/po';

describe('hashline file helpers on the edge', () => {
  it('exports the names the Node module exports', () => {
    const edge = { computeFileTag, decodeUtf8, displayPath, isWritableFile, resolveInputPath, resolveReadInputPath };
    expect(Object.keys(edge).sort()).toEqual(Object.keys(nodeFiles).sort());
  });

  it('tags, decodes and displays exactly as the Node host does', () => {
    const bytes = new TextEncoder().encode('héllo\n');
    const nodeCrypto = { sha256Sync: (data: Uint8Array) => createHash('sha256').update(data).digest() };
    expect(computeFileTag(bytes)).toBe(nodeFiles.computeFileTag(bytes, nodeCrypto));
    expect(computeFileTag(bytes, nodeCrypto)).toBe(nodeFiles.computeFileTag(bytes, nodeCrypto));
    expect(decodeUtf8(bytes, 'a.txt')).toBe(nodeFiles.decodeUtf8(bytes, 'a.txt'));
    expect(() => decodeUtf8(Uint8Array.from([0x80]), 'binary.txt')).toThrow('binary.txt');
    expect(displayPath('/workspace/src/a.ts', '/workspace')).toBe('src/a.ts');
    expect(displayPath('/tmp/a.ts', '/workspace')).toBe('/tmp/a.ts');
  });

  it('resolves relative, absolute, @-prefixed, Unicode-space and file URL inputs like the Node host', () => {
    expect(resolveInputPath('src/a.ts', '/workspace')).toBe('/workspace/src/a.ts');
    expect(resolveInputPath('/tmp/a.ts', '/workspace')).toBe('/tmp/a.ts');
    expect(resolveInputPath('@src/a.ts', '/workspace')).toBe('/workspace/src/a.ts');
    expect(resolveInputPath('space\u00a0name/a.ts', '/workspace')).toBe('/workspace/space name/a.ts');
    expect(resolveInputPath('file:///tmp/a%20b.ts', '/workspace')).toBe('/tmp/a b.ts');
  });

  it('expands a leading tilde to the edge home directory instead of the process home', () => {
    expect(resolveInputPath('~', '/workspace')).toBe(EDGE_HOME);
    expect(resolveInputPath('~/notes/a.md', '/workspace')).toBe(`${EDGE_HOME}/notes/a.md`);
    expect(resolveInputPath('~other/a.md', '/workspace')).toBe('/workspace/~other/a.md');
  });

  it('resolves a read path without probing the filesystem for look-alike names', async () => {
    await expect(resolveReadInputPath("capture's.txt", '/workspace')).resolves.toBe("/workspace/capture's.txt");
    await expect(resolveReadInputPath('~/a.md', '/workspace')).resolves.toBe(`${EDGE_HOME}/a.md`);
  });

  it('treats every path as writable because the edge filesystem has no permission bits', async () => {
    await expect(isWritableFile('/workspace/a.txt')).resolves.toBe(true);
    await expect(isWritableFile('/workspace/missing.txt')).resolves.toBe(true);
  });
});
