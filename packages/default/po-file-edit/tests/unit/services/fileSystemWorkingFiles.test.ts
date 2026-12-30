import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_WORKING_BYTES } from '../../../src/services/fileEditsViews';
import { FileSystemWorkingFiles } from '../../../src/services/fileSystemWorkingFiles';
import { NodeWorkingFiles } from '../../../src/services/nodeWorkingFiles/sync';

const nativePath = createNodePlatform().path;

let root: string;
let outside: string;

const files = () => new FileSystemWorkingFiles(nativePath, createNodePlatform({ homeDirectory: root }).env(root));

function write(relative: string, content: string | Buffer, base = root): string {
  const filePath = path.join(base, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-working-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-outside-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('FileSystemWorkingFiles.readWorking', () => {
  it('shows the text and hash the Node reader shows for the same file', async () => {
    const filePath = write('src/a.ts', 'const a = 1;\n');
    const view = await files().readWorking(filePath, root);
    expect(view).toEqual(
      await new NodeWorkingFiles(
        nativePath,
        createNodePlatform({ homeDirectory: root }).env(root),
        createNodePlatform().guardedFiles,
      ).readWorking(filePath, root),
    );
    expect(view).toMatchObject({ content: 'const a = 1;\n', unavailable: false });
    expect(view.hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('keeps a byte-order mark in the text, like a Node utf8 read', async () => {
    const filePath = write('bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x')]));
    expect((await files().readWorking(filePath)).content).toBe('\ufeffx');
  });

  it.each([
    { name: 'a binary file', build: () => write('image.bin', Buffer.from([0x89, 0x00, 0x01])), reason: 'binary' },
    {
      name: 'a file past the working cap',
      build: () => write('huge.txt', 'x'.repeat(MAX_WORKING_BYTES + 1)),
      reason: `larger than ${MAX_WORKING_BYTES} bytes`,
    },
    { name: 'a directory', build: () => path.join(root, 'src'), reason: 'not a regular file' },
    { name: 'a file that is not there', build: () => path.join(root, 'absent.ts'), reason: 'no longer exists' },
  ])('refuses $name and says why', async ({ build, reason }) => {
    fs.mkdirSync(path.join(root, 'src'));
    const view = await files().readWorking(build(), root);
    expect(view).toMatchObject({ content: '', hash: '', unavailable: true });
    expect(view.reason).toContain(reason);
  });

  it('serves a file exactly at the working cap', async () => {
    const content = 'x'.repeat(MAX_WORKING_BYTES);
    const view = await files().readWorking(write('limit.txt', content), root);
    expect(view).toMatchObject({ content, unavailable: false });
  });

  it('refuses a link that leaves the readable directory, and agrees with Node about it', async () => {
    const secret = write('secret.txt', 'secret', outside);
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(secret, link);
    const view = await files().readWorking(link, root);
    expect(view).toMatchObject({ content: '', unavailable: true });
    expect(view).toEqual(
      await new NodeWorkingFiles(
        nativePath,
        createNodePlatform({ homeDirectory: root }).env(root),
        createNodePlatform().guardedFiles,
      ).readWorking(link, root),
    );
  });

  it('refuses a file whose directory is a link out of the readable directory', async () => {
    write('data.txt', 'data', outside);
    fs.symlinkSync(outside, path.join(root, 'escape'), 'dir');
    expect(await files().readWorking(path.join(root, 'escape', 'data.txt'), root)).toMatchObject({
      content: '',
      unavailable: true,
    });
  });

  it('reads a file outside any root when none is given, as a recorded outside file is viewable', async () => {
    const filePath = write('note.txt', 'outside note', outside);
    expect(await files().readWorking(filePath)).toMatchObject({ content: 'outside note', unavailable: false });
  });
});

describe('FileSystemWorkingFiles.isRealPathInside', () => {
  it('passes a file inside the root and one that does not exist yet', async () => {
    const filePath = write('a.txt', 'x');
    expect(await files().isRealPathInside(root, filePath)).toBe(true);
    expect(await files().isRealPathInside(root, path.join(root, 'later.txt'))).toBe(true);
  });

  it('fails a link that resolves outside the root, and a path beside the root', async () => {
    const target = write('t.txt', 'x', outside);
    fs.symlinkSync(target, path.join(root, 'link.txt'));
    expect(await files().isRealPathInside(root, path.join(root, 'link.txt'))).toBe(false);
    expect(await files().isRealPathInside(root, target)).toBe(false);
  });

  it('agrees with Node about a root that is itself reached through a link', async () => {
    const filePath = write('a.txt', 'x');
    const alias = path.join(os.tmpdir(), `po-file-edit-root-alias-${path.basename(root)}`);
    fs.symlinkSync(root, alias, 'dir');
    try {
      expect(await files().isRealPathInside(alias, filePath)).toBe(
        await new NodeWorkingFiles(
          nativePath,
          createNodePlatform({ homeDirectory: root }).env(root),
          createNodePlatform().guardedFiles,
        ).isRealPathInside(alias, filePath),
      );
      expect(await files().isRealPathInside(alias, filePath)).toBe(true);
    } finally {
      fs.rmSync(alias, { force: true });
    }
  });
});

describe('FileSystemWorkingFiles.save', () => {
  const save = (filePath: string, content: string, expectedHash: string) =>
    files().save({ filePath, root, content, expectedHash });

  it('replaces the content when the file still holds what the reader opened', async () => {
    const filePath = write('a.txt', 'one');
    const opened = await files().readWorking(filePath, root);
    const outcome = await save(filePath, 'two, and longer', opened.hash);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('two, and longer');
    expect(outcome).toEqual({ status: 'saved', hash: (await files().readWorking(filePath, root)).hash });
  });

  it('truncates when the new content is shorter', async () => {
    const filePath = write('a.txt', 'a much longer original');
    const opened = await files().readWorking(filePath, root);
    await save(filePath, 'short', opened.hash);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('short');
  });

  it('answers stale with the hash the file holds now, and writes nothing', async () => {
    const filePath = write('a.txt', 'one');
    const opened = await files().readWorking(filePath, root);
    fs.writeFileSync(filePath, 'changed elsewhere');
    const outcome = await save(filePath, 'mine', opened.hash);
    expect(outcome).toEqual({ status: 'stale', hash: (await files().readWorking(filePath, root)).hash });
    expect(fs.readFileSync(filePath, 'utf8')).toBe('changed elsewhere');
  });

  it('lets exactly one of two saves from the same read win', async () => {
    const filePath = write('a.txt', 'one');
    const opened = await files().readWorking(filePath, root);
    const outcomes = await Promise.all([save(filePath, 'first', opened.hash), save(filePath, 'second', opened.hash)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['saved', 'stale']);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(outcomes[0]!.status === 'saved' ? 'first' : 'second');
  });

  it('will not save over a file the viewer cannot show', async () => {
    const filePath = write('image.bin', Buffer.from([0x00, 0x01]));
    expect(await save(filePath, 'text', 'anything')).toMatchObject({ status: 'unreadable' });
    expect(fs.readFileSync(filePath)).toEqual(Buffer.from([0x00, 0x01]));
  });

  it('will not write through a link that leaves the root', async () => {
    const target = write('t.txt', 'target', outside);
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(target, link);
    const hash = (await files().readWorking(target)).hash;
    const outcome = await save(link, 'overwritten', hash);
    expect(outcome.status).not.toBe('saved');
    expect(fs.readFileSync(target, 'utf8')).toBe('target');
  });

  it('refuses a directory, and throws for a path that is not there so the route can answer 409', async () => {
    fs.mkdirSync(path.join(root, 'dir'));
    await expect(save(path.join(root, 'dir'), 'x', 'h')).resolves.toMatchObject({ status: 'unreadable' });
    await expect(save(path.join(root, 'absent.txt'), 'x', 'h')).rejects.toThrow();
  });
});

describe('FileSystemWorkingFiles.remove', () => {
  it('deletes a file inside the root', async () => {
    const filePath = write('a.txt', 'x');
    expect(await files().remove(filePath, root)).toEqual({ status: 'removed' });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('counts a file that is already gone as removed', async () => {
    expect(await files().remove(path.join(root, 'absent.txt'), root)).toEqual({ status: 'removed' });
  });

  it('deletes the link itself, never what it names', async () => {
    const target = write('t.txt', 'target');
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(target, link);
    expect(await files().remove(link, root)).toEqual({ status: 'removed' });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('target');
  });

  it('leaves a file outside the root alone, reached by a link or by a linked directory', async () => {
    const target = write('t.txt', 'target', outside);
    fs.symlinkSync(target, path.join(root, 'link.txt'));
    fs.symlinkSync(outside, path.join(root, 'escape'), 'dir');
    expect(await files().remove(path.join(root, 'link.txt'), root)).toEqual({ status: 'outside' });
    expect(await files().remove(path.join(root, 'escape', 't.txt'), root)).toEqual({ status: 'outside' });
    expect(fs.existsSync(target)).toBe(true);
  });

  it('reports why a directory could not be deleted instead of removing a tree', async () => {
    write('dir/inner.txt', 'x');
    const outcome = await files().remove(path.join(root, 'dir'), root);
    expect(outcome.status).toBe('failed');
    expect(fs.existsSync(path.join(root, 'dir', 'inner.txt'))).toBe(true);
  });
});
