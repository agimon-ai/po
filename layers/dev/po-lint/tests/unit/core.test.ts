import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FileError } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLintCore } from '../../src/services/lintCore';
import { createWorkspaceEngine } from '../../src/services/workspaceEngine';
import { testModuleLoader, testPath } from '../testPath';

let root: string;
let repo: string;
let home: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-core-')));
  repo = path.join(root, 'repo');
  home = path.join(root, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(repo, 'first.ts'), 'export const first = 1;');
  fs.writeFileSync(path.join(repo, 'second.ts'), 'export const second = 2;');
  const plugin = path.join(repo, 'node_modules/@agimon-ai/vibe-lint-plugin-fixture');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(
    path.join(plugin, 'package.json'),
    JSON.stringify({ name: '@agimon-ai/vibe-lint-plugin-fixture', type: 'module', exports: './index.js' }),
  );
  fs.writeFileSync(
    path.join(plugin, 'index.js'),
    `export default {
    name: 'fixture', rules: {
      deterministic: { rule: 'Never suppress errors', rationale: 'Errors matter', preflight: true, check: () => 'Deterministic finding' },
      llm: { rule: 'Handle failures', rationale: 'Keep data safe' },
      ordinary: { rule: 'Check naming', rationale: 'Keep names clear', check: () => 'Ordinary finding' },
      broken: { rule: 'Broken plugin', rationale: 'Test diagnostics', check: () => { throw new Error('plugin crashed'); } }
    }
  };`,
  );
  fs.writeFileSync(
    path.join(repo, 'po-lint.config.yaml'),
    'root: true\nplugins: [fixture]\nrules:\n  deterministic: error\n  llm: warn\nboundaries:\n  - name: service\n    pattern: "*.ts"\n',
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function core(workspaceRoot = repo) {
  return createLintCore({
    path: testPath,
    moduleLoader: testModuleLoader,
    fs: createNodePlatform().env(repo),
    workspaceRoot,
    homeDirectory: home,
  });
}

describe('explicit workspace check facade', () => {
  it('still runs full-only deterministic checks when LLM review is disabled', async () => {
    fs.writeFileSync(
      path.join(repo, 'po-lint.config.yaml'),
      'root: true\nplugins: [fixture]\nrules: {ordinary: error, llm: warn, deterministic: error}',
    );
    const completion = vi.fn(async () => '{"violations":[]}');
    const result = await core().check([path.join(repo, 'first.ts')], { mode: 'full', skipLLM: true, completion });
    expect(result.violations.map((item) => item.message)).toEqual(
      expect.arrayContaining(['Deterministic finding', 'Ordinary finding']),
    );
    expect(completion).not.toHaveBeenCalled();
  });

  it.each(['timeoutMs', 'policyIdentity', 'modelReference', 'configFingerprint'] as const)(
    'isolates reviewers differing only by %s and preserves the successful sibling',
    async (field) => {
      const first = path.join(repo, 'first.ts');
      const second = path.join(repo, 'second.ts');
      const good = vi.fn(async () => '{"violations":[]}');
      const bad = vi.fn(async () => 'not json');
      const reviewer = { policyIdentity: 'shared', modelReference: 'team', timeoutMs: 5000, configFingerprint: 'cfg' };
      const result = await core().check([first, second], {
        reviewers: new Map([
          [first, { ...reviewer, completion: good }],
          [second, { ...reviewer, [field]: field === 'timeoutMs' ? 6000 : 'other', completion: bad }],
        ]),
      });
      expect(good).toHaveBeenCalledTimes(1);
      expect(bad).toHaveBeenCalledTimes(1);
      expect(result.failedFiles).toEqual([second]);
      expect(result.degraded).toBe(true);
      expect(result.violations.map(({ file }) => file)).toEqual([first, second]);
    },
  );

  it('batches unmatched siblings without inventing a display boundary or crossing directories', async () => {
    fs.mkdirSync(path.join(repo, 'nested'));
    const files = ['first.js', 'nested/third.js', 'second.js'];
    for (const file of files) fs.writeFileSync(path.join(repo, file), 'export {};');
    const completion = vi.fn(async () => '{"violations":[]}');
    const runtime = core();
    const result = await runtime.check(files, { completion });
    expect(completion).toHaveBeenCalledTimes(2);
    expect(result.filesReviewed).toEqual(files.map((file) => path.join(repo, file)));
    expect((await runtime.check([files[0]], { completion })).boundary).toBeUndefined();
  });
  it('offers deterministic and rules-only modes without touching a model', async () => {
    const completion = vi.fn(async () => '{"violations":[]}');
    const runtime = core();
    const preflight = await runtime.check(['first.ts'], { mode: 'preflight', completion });
    expect(preflight.violations.map(({ ruleId }) => ruleId)).toEqual(['deterministic']);
    expect(preflight.degraded).not.toBe(true);
    const ruleOnly = await runtime.check(['first.ts', 'second.ts', 'first.ts'], { mode: 'rules', completion });
    expect(ruleOnly.filesReviewed).toHaveLength(2);
    expect(ruleOnly.appliedRules?.find(({ ruleId }) => ruleId === 'llm')?.appliesTo).toHaveLength(2);
    expect(ruleOnly.violations).toEqual([]);
    expect(completion).not.toHaveBeenCalled();
  });

  it('groups one model request by service boundary and merges deterministic findings', async () => {
    const completion = vi.fn(async () => '{"violations":[]}');
    const result = await core().check(['first.ts', 'second.ts'], { completion });
    expect(completion).toHaveBeenCalledTimes(1);
    expect(result.filesReviewed).toHaveLength(2);
    expect(result.violations).toHaveLength(2);
    expect(result.degraded).not.toBe(true);
  });

  it('keeps non-preflight check functions and reports thrown checks as degraded', async () => {
    fs.appendFileSync(
      path.join(repo, 'po-lint.config.yaml'),
      'overrides:\n  - files: ["*.ts"]\n    rules:\n      ordinary: warn\n      broken: error\n',
    );
    const result = await core().check(['first.ts'], { completion: async () => '{"violations":[]}' });
    expect(result.violations.map(({ ruleId }) => ruleId)).toEqual(['deterministic', 'ordinary', 'broken']);
    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toContain('plugin crashed');
  });

  it('invalidates config caches and observes changed patterns', async () => {
    const runtime = core();
    expect(await runtime.patterns('first.ts')).toEqual([]);
    fs.appendFileSync(
      path.join(repo, 'po-lint.config.yaml'),
      'patterns:\n  fixture:\n    description: New guidance\n    includes: ["*.ts"]\n',
    );
    expect(await runtime.patterns('first.ts')).toEqual([]);
    runtime.invalidate();
    expect((await runtime.patterns('first.ts'))[0].description).toBe('New guidance');
    expect((await runtime.boundary('first.ts')).boundaryId).toContain('service');
    expect((await runtime.load('first.ts')).configRoot).toBe(repo);
  });

  it('resolves future pattern paths through a canonical directory but keeps checks strict', async () => {
    const directory = path.join(repo, 'actual');
    fs.mkdirSync(directory);
    fs.symlinkSync(directory, path.join(repo, 'alias'), 'dir');
    fs.appendFileSync(
      path.join(repo, 'po-lint.config.yaml'),
      'patterns:\n  future:\n    description: Future guidance\n    includes: ["actual/**/*.ts"]\n',
    );
    const runtime = core();
    const planned = 'alias/services/foo/index.ts';
    await expect(runtime.patternsForPath(planned)).resolves.toEqual([
      path.join(directory, 'services/foo/index.ts'),
      [expect.objectContaining({ description: 'Future guidance' })],
    ]);
    await expect(runtime.check([planned], { mode: 'rules' })).rejects.toThrow();
  });

  it('refuses future patterns under escaping or dangling symlinks, non-directories and inaccessible paths', async () => {
    fs.symlinkSync(home, path.join(repo, 'outside'), 'dir');
    fs.symlinkSync(path.join(home, 'missing'), path.join(repo, 'dangling'), 'dir');
    const platformFs = createNodePlatform().env(repo);
    const canonicalPath = platformFs.canonicalPath.bind(platformFs);
    vi.spyOn(platformFs, 'canonicalPath').mockImplementation(async (file, context) => {
      if (file === path.join(repo, 'denied/file.ts'))
        return {
          ok: false,
          error: new FileError({ code: 'permission_denied', message: 'Permission denied', path: file }),
        };
      return canonicalPath(file, context);
    });
    const runtime = createLintCore({
      path: testPath,
      moduleLoader: testModuleLoader,
      fs: platformFs,
      workspaceRoot: repo,
      homeDirectory: home,
    });
    await expect(runtime.patterns('outside/new/file.ts')).rejects.toThrow('outside the workspace');
    await expect(runtime.patterns('dangling/new/file.ts')).rejects.toThrow();
    await expect(runtime.patterns('first.ts/new/file.ts')).rejects.toThrow();
    await expect(runtime.patterns('denied/file.ts')).rejects.toThrow('Permission denied');
  });

  it('reloads a rebuilt CommonJS rule plugin, including its chunks, after invalidate', async () => {
    const plugin = path.join(repo, 'node_modules/@agimon-ai/vibe-lint-plugin-hot');
    fs.mkdirSync(path.join(plugin, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(plugin, 'package.json'),
      JSON.stringify({ name: '@agimon-ai/vibe-lint-plugin-hot', main: './dist/index.cjs' }),
    );
    fs.writeFileSync(
      path.join(plugin, 'dist/index.cjs'),
      `const { message } = require('./chunk.cjs');
module.exports = { rules: { hot: { rule: 'r', rationale: 'r', preflight: true, check: () => message } } };`,
    );
    const build = (message: string) =>
      fs.writeFileSync(path.join(plugin, 'dist/chunk.cjs'), `module.exports = { message: '${message}' };`);
    build('before');
    fs.writeFileSync(
      path.join(repo, 'po-lint.config.yaml'),
      'root: true\nplugins: [hot]\nrules:\n  hot: error\nboundaries:\n  - name: service\n    pattern: "*.ts"\n',
    );
    const runtime = core();
    const message = async () => (await runtime.check(['first.ts'], { mode: 'preflight' })).violations[0]?.message;
    expect(await message()).toContain('before');
    build('after');
    expect(await message()).toContain('before');
    runtime.invalidate();
    expect(await message()).toContain('after');
  });

  it('resolves a symlink workspace root without losing configuration or canonical tracker paths', async () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(repo, alias, 'dir');
    const runtime = core(alias);
    expect((await runtime.load('first.ts')).configRoot).toBe(repo);
    expect((await runtime.check([path.join(repo, 'first.ts')], { mode: 'rules' })).filesReviewed).toEqual([
      path.join(repo, 'first.ts'),
    ]);
  });

  it('refuses lexical and symlink escapes, empty paths, invalid options and excess files', async () => {
    const runtime = core();
    fs.writeFileSync(path.join(root, 'outside.ts'), 'outside');
    fs.symlinkSync(path.join(root, 'outside.ts'), path.join(repo, 'escape.ts'));
    await expect(runtime.check(['../outside.ts'])).rejects.toThrow('outside the workspace');
    await expect(runtime.check(['escape.ts'])).rejects.toThrow('outside the workspace');
    await expect(runtime.check([''])).rejects.toThrow('Invalid file path');
    await expect(runtime.check(['first.ts'], { mode: 'invalid' as 'full' })).rejects.toThrow('Invalid review mode');
    await expect(runtime.check(Array<string>(257).fill('first.ts'))).rejects.toThrow('256');
    expect((await runtime.check([])).summary).toBe('No violations found.');
  });

  it('drops configured ignored files and still returns missing-model degradation for reviewable files', async () => {
    fs.appendFileSync(path.join(repo, 'po-lint.config.yaml'), 'ignore: ["second.ts"]\n');
    const result = await core().check(['first.ts', 'second.ts']);
    expect(result.filesReviewed).toEqual([path.join(repo, 'first.ts')]);
    expect(result.degraded).toBe(true);
  });
});
it('detaches sibling rule preparations and retries invalid documents', () => {
  const { prepareDocument } = createWorkspaceEngine();
  const first = prepareDocument('rules: { a: warn }');
  Object.assign(first.rules!, { a: 'off' });
  expect(prepareDocument('rules: { a: warn }').rules).toEqual({ a: 'warn' });
  expect(() => prepareDocument('rules: [')).toThrow();
  expect(prepareDocument('rules: { a: error }').rules).toEqual({ a: 'error' });
});
