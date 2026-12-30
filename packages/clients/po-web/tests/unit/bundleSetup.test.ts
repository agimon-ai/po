import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, test } from 'vitest';

import { isSelectablePluginPackage, localBuildFailures } from '../support/bundleSetup';

test('sync errors show the failed local package and its build output when available', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-report-'));
  try {
    expect(localBuildFailures(root)).toBe('');
    fs.mkdirSync(path.join(root, 'build'));
    fs.writeFileSync(
      path.join(root, 'build', 'last-attempt.json'),
      JSON.stringify({ roots: [{ unsynced: [{ selector: '/pkg', reason: 'build failed', stderr: ['TS2883'] }] }] }),
    );
    expect(localBuildFailures(root)).toBe('/pkg\nbuild failed\nTS2883');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selectable plugin filter excludes fixed host packages but keeps po-codemode', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-selectable-'));
  try {
    const fixedDir = path.join(root, 'po-vault');
    const codemodeDir = path.join(root, 'po-codemode');
    fs.mkdirSync(fixedDir);
    fs.mkdirSync(codemodeDir);
    fs.writeFileSync(path.join(fixedDir, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-vault' }));
    fs.writeFileSync(path.join(codemodeDir, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-codemode' }));
    expect(isSelectablePluginPackage(fixedDir)).toBe(false);
    expect(isSelectablePluginPackage(codemodeDir)).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
