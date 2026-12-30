import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nativePath from 'node:path';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createScaffoldTemplates } from '@agimon-ai/po-scaffold';
import { Path as TestPath, Effect as TestEffect } from 'effect';
import { describe, expect, it } from 'vitest';

import { createNodeConfinedWrite } from '../../src/builders/server/confinedWrite';
const testPath = TestPath.make({
  ...TestEffect.runSync(TestEffect.provide(TestPath.Path, TestPath.layer)),
  ...nativePath,
});

describe('Node confinedWrite binding', () => {
  const signal = new AbortController().signal;

  it('rejects a dangling symlink at projectPath on both previewFeature and add even with zero selected files', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'po-node-confined-write-'));
    try {
      const repo = path.join(base, 'repo');
      mkdirSync(repo, { recursive: true });
      // Dangling symlink beneath checkout root
      symlinkSync(path.join(base, 'does-not-exist'), path.join(repo, 'dangling-project'));

      const templates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: repo,
        fs: createNodePlatform().env(repo),
        confinedWrite: createNodeConfinedWrite(process.platform),
        readTemplate: async (file) =>
          file === 'scaffold.yaml'
            ? [
                'boilerplate: []',
                'features:',
                '  - name: optional-feature',
                '    includes: ["a.md->a.md?flag=yes"]',
                '    variables_schema: { type: object, properties: { flag: { type: string } } }',
              ].join('\n')
            : '# a',
      });

      await expect(
        templates.previewFeature(
          { feature: 'optional-feature', projectPath: 'dangling-project', variables: { flag: 'no' } },
          signal,
        ),
      ).rejects.toThrow('scaffold_path_invalid');

      await expect(
        templates.add(
          { feature: 'optional-feature', projectPath: 'dangling-project', variables: { flag: 'no' } },
          signal,
        ),
      ).rejects.toThrow('scaffold_path_invalid');

      expect(existsSync(path.join(base, 'does-not-exist'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('preflights new writes without creating directories and rejects invalid destinations', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'po-node-confined-write-'));
    try {
      const binding = createNodeConfinedWrite(process.platform);
      await binding.preflight!(root);
      await binding.preflight!(root, []);
      await binding.preflight!(root, [root, path.join(root, 'nested', 'note.txt')]);
      expect(existsSync(path.join(root, 'nested'))).toBe(false);
      await binding.write(root, 'nested/note.txt', 'note');
      expect(readFileSync(path.join(root, 'nested', 'note.txt'), 'utf8')).toBe('note');

      const file = path.join(root, 'not-a-directory');
      writeFileSync(file, 'keep');
      await expect(binding.preflight!(file, ['note.txt'])).rejects.toThrow('root is not a directory');
      await expect(binding.preflight!(path.join(root, 'missing'), ['note.txt'])).rejects.toThrow('root does not exist');
      await expect(binding.preflight!(root, ['not-a-directory/note.txt'])).rejects.toThrow('ancestor');
      await expect(binding.preflight!(root, ['../note.txt'])).rejects.toThrow('escapes the checkout root');
      expect(readFileSync(file, 'utf8')).toBe('keep');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses win32 platform with 503 scaffold_destination_unavailable', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'po-node-confined-win32-'));
    try {
      const templates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: base,
        fs: createNodePlatform().env(base),
        confinedWrite: createNodeConfinedWrite('win32'),
        readTemplate: async (file) =>
          file === 'scaffold.yaml' ? 'boilerplate:\n  - name: note\n    includes: [note.md]\nfeatures: []\n' : '# note',
      });
      await expect(templates.preview({ boilerplate: 'note', variables: {} }, signal)).rejects.toThrow(
        'scaffold_destination_unavailable',
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
