import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NodeTreeManifestAdapter } from '../../../src/services/treeManifest/sync';

const nodeFiles = new NodeExecutionEnv({ cwd: process.cwd() });
let root: string;

function write(relative: string, content: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-manifest-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('NodeTreeManifestAdapter', () => {
  it('fingerprints one file by size and modification time, and nothing for what is not there', async () => {
    const manifests = new NodeTreeManifestAdapter(nodeFiles);
    const filePath = write('a.txt', 'content');
    fs.utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    expect(await manifests.fingerprint(filePath)).toBe('7:1700000000000');
    expect(await manifests.fingerprint(path.join(root, 'absent.txt'))).toBeUndefined();
    expect(await manifests.fingerprint(root)).toBeUndefined();
  });

  it('reports a path that moved, appeared or vanished between two manifests', () => {
    const manifests = new NodeTreeManifestAdapter(nodeFiles);
    const before = {
      entries: new Map([
        ['/a', '1:1'],
        ['/b', '1:1'],
        ['/gone', '1:1'],
      ]),
    };
    const after = {
      entries: new Map([
        ['/a', '1:1'],
        ['/b', '2:2'],
        ['/new', '1:1'],
      ]),
    };
    expect(manifests.changed(before, after)).toEqual(['/b', '/gone', '/new']);
  });

  it('reads back when one file was last written, and nothing for what is not a file', async () => {
    const manifests = new NodeTreeManifestAdapter(nodeFiles);
    const filePath = write('a.txt', 'content');
    fs.utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    expect(await manifests.modifiedAt(filePath)).toBe(1_700_000_000_000);
    expect(await manifests.modifiedAt(path.join(root, 'absent.txt'))).toBeUndefined();
    expect(await manifests.modifiedAt(root)).toBeUndefined();
  });

  it('answers whether two fingerprints disagree about size, and nothing else', async () => {
    const manifests = new NodeTreeManifestAdapter(nodeFiles);
    const filePath = write('a.txt', 'content');
    const first = await manifests.fingerprint(filePath);
    // A pure touch moves the modification time and leaves the size alone.
    fs.utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const touched = await manifests.fingerprint(filePath);
    expect(touched).not.toBe(first);
    expect(manifests.sizeChanged(first, touched)).toBe(false);

    fs.writeFileSync(filePath, 'content, now longer');
    const rewritten = await manifests.fingerprint(filePath);
    expect(manifests.sizeChanged(touched, rewritten)).toBe(true);

    // A path that appeared or vanished is a creation or a deletion, which the
    // caller reads off the manifests rather than asking about here.
    expect(manifests.sizeChanged(undefined, rewritten)).toBe(false);
    expect(manifests.sizeChanged(first, undefined)).toBe(false);
  });
});
