import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import { createLintCore } from '../../../src/services/lintCore';
import { testModuleLoader, testPath } from '../../testPath';

const workspaceRoot = fileURLToPath(new URL('../../../../../..', import.meta.url));

it('runs repository core and po-extension presets in-process without thrown rules', async () => {
  const homeDirectory = await mkdtemp(path.join(os.tmpdir(), 'po-vibe-plugin-home-'));
  try {
    const core = createLintCore({
      path: testPath,
      moduleLoader: testModuleLoader,
      fs: createNodePlatform().env(workspaceRoot),
      workspaceRoot,
      homeDirectory,
    });
    const file = 'layers/dev/po-lint/src/services/ruleResolver/index.ts';
    const config = await core.load(file);
    expect(config.plugins.map((plugin) => plugin.name)).toEqual(expect.arrayContaining(['core', 'po-extension']));
    expect(config.rules.has('boundary-import-allowlist')).toBe(true);
    const result = await core.check([file], { mode: 'preflight' });
    expect(result.filesReviewed).toHaveLength(1);
    expect(result.degraded, result.degradedReason).not.toBe(true);
    expect(result.violations.filter((item) => /Rule .* failed:/.test(item.message))).toEqual([]);
  } finally {
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

it('resolves the shipped po-extension preset in a workspace outside the repository', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'po-vibe-external-'));
  try {
    await writeFile(
      path.join(root, 'po-lint.config.yaml'),
      'plugins: [po-extension]\nextends: [po-extension/recommended]\n',
    );
    await writeFile(path.join(root, 'index.ts'), 'export {};\n');
    for (let directory = await realpath(root); ; directory = path.dirname(directory)) {
      await expect(access(path.join(directory, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
      if (directory === path.dirname(directory)) break;
    }
    const core = createLintCore({
      path: testPath,
      moduleLoader: testModuleLoader,
      fs: createNodePlatform().env(root),
      workspaceRoot: root,
      homeDirectory: root,
    });
    const config = await core.load('index.ts');
    expect(config.plugins.map((plugin) => plugin.name)).toContain('po-extension');
    expect(config.rules.has('no-ambient-host-access')).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
