import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { nodeSessionMcpDirectories, nodeSessionMcpFiles } from '../../../src/services/sessionMcpFiles';
import {
  fileSystemSessionMcpDirectories,
  fileSystemSessionMcpFiles,
} from '../../../src/services/sessionMcpFiles/fileSystem';

const testPath = createNodePlatform().path;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const created = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-files-')));
  roots.push(created);
  return created;
}

// The host file system provides the session MCP files and directories.
const ports = [
  [
    'a file system',
    () => {
      const env = new NodeExecutionEnv({ cwd: os.tmpdir() });
      return { files: fileSystemSessionMcpFiles(testPath, env), directories: fileSystemSessionMcpDirectories(env) };
    },
  ],
] as const;

describe.each(ports)('session MCP files over %s', (_name, make) => {
  it('reads nothing from a missing file, and replaces a file with private content, making its directory', async () => {
    const { files } = make();
    const directory = root();
    const file = path.join(directory, 'state', 'nested', 'records.json');

    expect(await files.read(file)).toBeUndefined();
    await files.replace(file, 'first');
    await files.replace(file, 'second');

    expect(await files.read(file)).toBe('second');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['records.json']);
  });

  it('does not read a directory as a missing file', async () => {
    const { files } = make();
    await expect(files.read(root())).rejects.toThrow();
  });

  it('keeps the previous content and leaves no temporary file when the replacement cannot be written', async () => {
    const { files } = make();
    const directory = root();
    const file = path.join(directory, 'records.json');
    await files.replace(file, 'kept');
    fs.chmodSync(directory, 0o500);
    try {
      await expect(files.replace(file, 'lost')).rejects.toThrow();
    } finally {
      fs.chmodSync(directory, 0o700);
    }
    expect(await files.read(file)).toBe('kept');
    expect(fs.readdirSync(directory)).toEqual(['records.json']);
  });
});

it('never writes private content if applying the admitted file mode fails', async () => {
  const directory = root();
  const file = path.join(directory, 'records.json');
  fs.writeFileSync(file, 'kept', { mode: 0o600 });
  const refused = new Error('Mode change refused');
  const files = fileSystemSessionMcpFiles(
    testPath,
    new NodeExecutionEnv({ cwd: directory }),
    async (temporary, mode) => {
      expect(mode).toBe(0o600);
      expect(fs.readFileSync(temporary, 'utf8')).toBe('');
      throw refused;
    },
  );
  await expect(files.replace(file, 'private text')).rejects.toBe(refused);
  expect(await files.read(file)).toBe('kept');
  expect(fs.readdirSync(directory)).toEqual(['records.json']);
});

it('refuses implicit local disk access when no host file system is injected', () => {
  expect(() => nodeSessionMcpFiles(testPath)).toThrow('no local disk');
  expect(() => nodeSessionMcpDirectories()).toThrow('no local disk');
});
describe.each(ports)('session MCP directories over %s', (_name, make) => {
  it('resolves through a link, reports a missing path as undefined, and tells a directory from a file', async () => {
    const { directories } = make();
    const base = root();
    fs.mkdirSync(path.join(base, 'real', 'child'), { recursive: true });
    fs.writeFileSync(path.join(base, 'real', 'note.txt'), 'x');
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));

    expect(await directories.resolve(path.join(base, 'link'))).toBe(path.join(base, 'real'));
    expect(await directories.resolve(path.join(base, 'missing'))).toBeUndefined();
    expect(await directories.isDirectory(path.join(base, 'real', 'child'))).toBe(true);
    expect(await directories.isDirectory(path.join(base, 'real', 'note.txt'))).toBe(false);
    await expect(directories.isDirectory(path.join(base, 'missing'))).rejects.toThrow();
    expect(await directories.exists(path.join(base, 'real', 'child'))).toBe(true);
    expect(await directories.exists(path.join(base, 'missing'))).toBe(false);
  });
});
