import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { manifestName } from '@agimon-ai/po-host-node/poPackage';
import { afterEach, describe, expect, it } from 'vitest';

import { PO_PACKAGE_NAME } from '../../../src/services/poPackage';

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-package-')));
  temporaryRoots.push(root);
  return root;
}

function writePackage(directory: string, name?: string): string {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), name === undefined ? '{}' : JSON.stringify({ name }));
  return directory;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('manifestName', () => {
  it('reads the name of a package root', () => {
    const root = writePackage(temporaryRoot(), PO_PACKAGE_NAME);

    expect(manifestName(root)).toBe(PO_PACKAGE_NAME);
  });

  it('treats a missing, unreadable, or nameless manifest as no package', () => {
    const root = temporaryRoot();

    expect(manifestName(path.join(root, 'absent'))).toBeUndefined();
    expect(manifestName(writePackage(path.join(root, 'nameless')))).toBeUndefined();

    fs.writeFileSync(path.join(root, 'package.json'), 'not json');
    expect(manifestName(root)).toBeUndefined();
  });
});
