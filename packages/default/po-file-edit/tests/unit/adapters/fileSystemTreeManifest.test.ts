import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileSystemTreeManifestAdapter } from '../../../src/services/fileSystemTreeManifest';
import { NodeTreeManifestAdapter } from '../../../src/services/treeManifest/sync';

let root: string;

function adapter(): FileSystemTreeManifestAdapter {
  return new FileSystemTreeManifestAdapter(createNodePlatform({ homeDirectory: root }).env(root));
}

function write(relative: string, content: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-manifest-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('FileSystemTreeManifestAdapter', () => {
  it('follows a file symlink for single-file metadata', async () => {
    const manifests = adapter();
    const filePath = write('target.txt', 'content');
    const linkPath = path.join(root, 'link.txt');
    fs.symlinkSync(filePath, linkPath);
    expect(await manifests.fingerprint(linkPath)).toBe(await manifests.fingerprint(filePath));
    expect(await manifests.modifiedAt(linkPath)).toBe(await manifests.modifiedAt(filePath));
    expect(await manifests.fingerprint(path.join(root, 'absent.txt'))).toBeUndefined();
  });

  it('records the same fingerprints as the Node adapter, so a host change does not read as an edit', async () => {
    const filePath = write('a.txt', 'content');
    expect(await adapter().fingerprint(filePath)).toBe(
      await new NodeTreeManifestAdapter(createNodePlatform({ homeDirectory: root }).env(root)).fingerprint(filePath),
    );
  });

  it('reads back when one file was last written, and nothing for what is not a file', async () => {
    const manifests = adapter();
    const filePath = write('a.txt', 'content');
    fs.utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    expect(await manifests.modifiedAt(filePath)).toBe(1_700_000_000_000);
    expect(await manifests.modifiedAt(path.join(root, 'absent.txt'))).toBeUndefined();
    expect(await manifests.modifiedAt(root)).toBeUndefined();
  });

  it('answers whether two fingerprints disagree about size, and nothing else', async () => {
    const manifests = adapter();
    const filePath = write('a.txt', 'content');
    const first = await manifests.fingerprint(filePath);
    fs.utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const touched = await manifests.fingerprint(filePath);
    expect(touched).not.toBe(first);
    expect(manifests.sizeChanged(first, touched)).toBe(false);

    fs.writeFileSync(filePath, 'content, now longer');
    const rewritten = await manifests.fingerprint(filePath);
    expect(manifests.sizeChanged(touched, rewritten)).toBe(true);

    expect(manifests.sizeChanged(undefined, rewritten)).toBe(false);
    expect(manifests.sizeChanged(first, undefined)).toBe(false);
  });
});
