import type { FileSystem, Result } from '@agimon-ai/po-agent/env';
import type { StorageConformanceAssertions } from '@agimon-ai/po-agent/testing';
// File system cases shared by NodeExecutionEnv (tests/fileSystem.test.ts) and DoFileSystem (workerd, src/bin/spike.ts).
// pi-durable's suite covers readers and watchers; these pin the plain operations to Node's behaviour.
import type { Context } from '@agimon-ai/po-contract/context';

export interface FileSystemCase {
  readonly name: string;
  run(): Promise<void>;
}

const code = (result: Result<unknown, { code: string }>) => (result.ok ? 'ok' : result.error.code);
const value = <T>(result: Result<T, unknown>): T => {
  if (!result.ok) throw new Error(`expected ok, got ${String((result.error as Error)?.message ?? result.error)}`);
  return result.value;
};

/** `withFs` hands each case a file system whose `cwd` is a fresh, empty, writable directory. */
export function createFileSystemCases(
  assert: StorageConformanceAssertions,
  context: Context,
  withFs: (use: (fs: FileSystem) => Promise<void>) => Promise<void>,
): FileSystemCase[] {
  const at = (name: string, test: (fs: FileSystem) => Promise<void>): FileSystemCase => ({
    name: `fs: ${name}`,
    run: () => withFs(test),
  });
  return [
    at('writes, overwrites and reads text and bytes, creating parents', async (fs) => {
      value(await fs.writeFile('a/b/c.txt', 'one', context));
      value(await fs.writeFile('a/b/c.txt', 'two', context));
      assert.strictEqual(value(await fs.readTextFile('a/b/c.txt', context)), 'two');
      value(await fs.writeFile('bin', new Uint8Array([0, 255, 1]), context));
      assert.deepEqual([...value(await fs.readBinaryFile('bin', context))], [0, 255, 1]);
      assert.strictEqual(value(await fs.fileInfo('a/b', context)).kind, 'directory');
    }),
    at('appends, creating a missing file', async (fs) => {
      value(await fs.appendFile('log', 'a', context));
      value(await fs.appendFile('log', 'b', context));
      assert.strictEqual(value(await fs.readTextFile('log', context)), 'ab');
    }),
    at('truncates and extends with zero bytes', async (fs) => {
      value(await fs.writeFile('t', 'hello', context));
      value(await fs.truncateFile('t', 2, context));
      assert.strictEqual(value(await fs.readTextFile('t', context)), 'he');
      value(await fs.truncateFile('t', 4, context));
      assert.deepEqual([...value(await fs.readBinaryFile('t', context))], [104, 101, 0, 0]);
      assert.strictEqual(code(await fs.truncateFile('missing', 0, context)), 'not_found');
    }),
    at('reports missing files and directories by code', async (fs) => {
      value(await fs.createDir('d', undefined, context));
      assert.strictEqual(code(await fs.readTextFile('missing', context)), 'not_found');
      assert.strictEqual(code(await fs.readTextFile('d', context)), 'is_directory');
      assert.strictEqual(code(await fs.fileInfo('missing', context)), 'not_found');
      assert.strictEqual(code(await fs.listDir('missing', context)), 'not_found');
      assert.strictEqual(value(await fs.exists('missing', context)), false);
      assert.strictEqual(value(await fs.exists('d', context)), true);
    }),
    at('lists direct children with kind and size', async (fs) => {
      value(await fs.writeFile('x.txt', 'abc', context));
      value(await fs.writeFile('sub/inner.txt', '', context));
      value(await fs.writeFile('sub-sibling', '', context));
      const entries = value(await fs.listDir('.', context))
        .map(({ name, kind, size }) => ({ name, kind, size: kind === 'file' ? size : 0 }))
        .sort((left, right) => left.name.localeCompare(right.name));
      assert.deepEqual(entries, [
        { name: 'sub', kind: 'directory', size: 0 },
        { name: 'sub-sibling', kind: 'file', size: 0 },
        { name: 'x.txt', kind: 'file', size: 3 },
      ]);
    }),
    at('renames files and whole directories', async (fs) => {
      value(await fs.writeFile('from.txt', 'f', context));
      value(await fs.writeFile('to.txt', 'old', context));
      value(await fs.renameFile('from.txt', 'to.txt', context));
      assert.strictEqual(value(await fs.readTextFile('to.txt', context)), 'f');
      assert.strictEqual(value(await fs.exists('from.txt', context)), false);
      value(await fs.writeFile('dir/deep/file', 'd', context));
      value(await fs.renameFile('dir', 'moved', context));
      assert.strictEqual(value(await fs.readTextFile('moved/deep/file', context)), 'd');
      assert.strictEqual(value(await fs.exists('dir', context)), false);
      assert.strictEqual(code(await fs.renameFile('missing', 'x', context)), 'not_found');
      assert.strictEqual(code(await fs.renameFile('to.txt', 'nowhere/x', context)), 'not_found');
    }),
    at('removes files and directories, recursive only on request', async (fs) => {
      value(await fs.writeFile('d/f', '', context));
      assert.strictEqual(code(await fs.remove('d', undefined, context)), 'is_directory');
      value(await fs.remove('d', { recursive: true }, context));
      assert.strictEqual(value(await fs.exists('d', context)), false);
      assert.strictEqual(code(await fs.remove('d', undefined, context)), 'not_found');
      value(await fs.remove('d', { force: true }, context));
    }),
    at('creates directories, recursive by default', async (fs) => {
      value(await fs.createDir('p/q/r', undefined, context));
      value(await fs.createDir('p/q/r', undefined, context));
      assert.strictEqual(code(await fs.createDir('m/n', { recursive: false }, context)), 'not_found');
      value(await fs.writeFile('file', '', context));
      assert.ok(!(await fs.writeFile('file/child', '', context)).ok);
    }),
    at('creates a folder without recursive exclusively, as a lock needs', async (fs) => {
      const attempts = await Promise.all(
        Array.from({ length: 5 }, () => fs.createDir('lock', { recursive: false }, context)),
      );
      assert.strictEqual(attempts.filter((attempt) => attempt.ok).length, 1);
      value(await fs.writeFile('lock/created', 'first', context));
      assert.strictEqual(code(await fs.createDir('lock', { recursive: false }, context)), 'already_exists');
      assert.strictEqual(value(await fs.readTextFile('lock/created', context)), 'first');
    }),
    at('resolves relative paths against cwd and canonicalises existing ones', async (fs) => {
      value(await fs.writeFile('c.txt', '', context));
      const absolute = value(await fs.absolutePath('./x/../c.txt', context));
      assert.strictEqual(absolute, `${fs.cwd.replace(/\/$/u, '')}/c.txt`);
      assert.strictEqual(code(await fs.canonicalPath('missing', context)), 'not_found');
    }),
    at('creates temporary files and directories that exist', async (fs) => {
      const directory = value(await fs.createTempDir('po-', context));
      assert.strictEqual(value(await fs.fileInfo(directory, context)).kind, 'directory');
      const file = value(await fs.createTempFile({ suffix: '.txt' }, context));
      assert.ok(file.endsWith('.txt'));
      assert.strictEqual(value(await fs.readTextFile(file, context)), '');
    }),
    at('supports additive statInfo, exclusive writeFileWithOptions, copyFile, and access', async (fs) => {
      assert.ok(typeof fs.statInfo === 'function');
      assert.ok(typeof fs.writeFileWithOptions === 'function');
      assert.ok(typeof fs.copyFile === 'function');
      assert.ok(typeof fs.access === 'function');

      value(await fs.writeFileWithOptions!('exclusive.txt', 'first', { flag: 'wx' }, context));
      assert.strictEqual(
        code(await fs.writeFileWithOptions!('exclusive.txt', 'second', { flag: 'wx' }, context)),
        'already_exists',
      );
      assert.strictEqual(value(await fs.readTextFile('exclusive.txt', context)), 'first');
      assert.strictEqual(
        code(await fs.writeFileWithOptions!('missing-parent/file.txt', 'x', { flag: 'w' }, context)),
        'not_found',
      );

      assert.strictEqual(value(await fs.statInfo!('exclusive.txt', context)).kind, 'file');
      assert.strictEqual(code(await fs.statInfo!('missing.txt', context)), 'not_found');

      value(await fs.copyFile!('exclusive.txt', 'copied.txt', { mode: 1 }, context));
      assert.strictEqual(value(await fs.readTextFile('copied.txt', context)), 'first');
      assert.strictEqual(
        code(await fs.copyFile!('exclusive.txt', 'copied.txt', { mode: 1 }, context)),
        'already_exists',
      );

      value(await fs.access!('copied.txt', 0, context));
      assert.strictEqual(code(await fs.access!('missing.txt', 0, context)), 'not_found');
    }),
  ];
}
