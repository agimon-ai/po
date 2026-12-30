import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAuthorBridgeState } from '../../src/models/authorBridgeState';
import { createAuthorCanvasRegistry } from '../../src/services/authorCanvasRegistry';
import {
  AUTHOR_DOCUMENT_MAX_BYTES,
  readSource,
  resolveDocument,
} from '../../src/services/structuredDocuments/document';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function bridge() {
  return createAuthorBridgeState({
    now: Date.now,
    issueToken: () => crypto.randomUUID(),
    invocation: { runExit: Effect.runPromiseExit },
    scheduleTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });
}

function registryFor(root: string, sessionId?: string, environment?: Record<string, string>) {
  const fileSystem = createNodePlatform().env(root);
  return createAuthorCanvasRegistry(root, bridge, sessionId, environment, undefined, fileSystem, () => ({
    path,
    guardedFiles: nodeGuardedFiles,
  }));
}

function resolveWorkspace(root: string, requested: string) {
  return resolveDocument(root, requested, undefined, undefined, undefined, { path, guardedFiles: nodeGuardedFiles });
}

describe('conversation Author canvas registry', () => {
  it('requires the host path and rejects Windows absolute and escaping paths', async () => {
    await expect(resolveDocument('.', 'note.txt')).rejects.toThrow('host Path service');
    const resolve = (name: string) =>
      resolveDocument('.', name, undefined, undefined, undefined, { path: path.win32, guardedFiles: nodeGuardedFiles });
    await expect(resolve('C:\\outside.txt')).rejects.toThrow('relative document path');
    await expect(resolve('..\\outside.txt')).rejects.toMatchObject({ status: 403 });
  });

  it.each(['leaf', 'parent'])('rejects a %s symlink redirect after workspace resolution', async (replacement) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-read-'));
    roots.push(root);
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await fs.mkdir(path.join(workspace, 'docs'), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(workspace, 'docs', 'note.txt'), 'allowed');
    await fs.writeFile(path.join(outside, 'note.txt'), 'secret');
    const source = await resolveWorkspace(workspace, 'docs/note.txt');
    const target = path.join(workspace, 'docs', ...(replacement === 'leaf' ? ['note.txt'] : []));
    await fs.rm(target, { recursive: true });
    await fs.symlink(replacement === 'leaf' ? path.join(outside, 'note.txt') : outside, target);
    await expect(readSource(source)).rejects.toThrow();
  });

  it('bounds workspace reads when the file grows after metadata was captured', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-read-'));
    roots.push(root);
    const target = path.join(root, 'note.txt');
    await fs.writeFile(target, 'safe');
    const source = await resolveWorkspace(root, 'note.txt');
    const originalStat = fs.stat.bind(fs);
    const originalOpen = fs.open.bind(fs);
    let grew = false;
    const grow = async () => {
      grew = true;
      await fs.truncate(target, AUTHOR_DOCUMENT_MAX_BYTES + 1);
    };
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const stat = await originalStat(...args);
      await grow();
      return stat;
    });
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const stat = handle.stat.bind(handle);
      let openStat = true;
      vi.spyOn(handle, 'stat').mockImplementation(async () => {
        const result = await stat();
        if (openStat) {
          openStat = false;
        } else {
          await grow();
        }
        return result;
      });
      return handle;
    });
    const bytes = await readSource(source);
    expect(grew).toBe(true);
    expect(new TextDecoder().decode(bytes)).toBe('safe');
  });

  it.each([AUTHOR_DOCUMENT_MAX_BYTES, AUTHOR_DOCUMENT_MAX_BYTES + 1])(
    'keeps the %i byte workspace preview boundary and closes the descriptor',
    async (size) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-read-'));
      roots.push(root);
      const target = path.join(root, 'note.txt');
      await fs.writeFile(target, 'safe');
      await fs.truncate(target, size);
      const source = await resolveWorkspace(root, 'note.txt');
      const originalOpen = fs.open.bind(fs);
      const close = vi.fn();
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        const originalClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          close();
          await originalClose();
        });
        return handle;
      });
      if (size > AUTHOR_DOCUMENT_MAX_BYTES) await expect(readSource(source)).rejects.toMatchObject({ status: 413 });
      else expect(await readSource(source)).toHaveLength(size);
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('rejects a directory instead of reading it as a workspace document', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-read-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'docs'));
    await expect(readSource(await resolveWorkspace(root, 'docs'))).rejects.toMatchObject({ status: 403 });
  });

  it.each(['replace', 'read failure'])('closes the workspace descriptor after %s', async (failure) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-read-'));
    roots.push(root);
    const target = path.join(root, 'note.txt');
    await fs.writeFile(target, 'safe');
    const source = await resolveWorkspace(root, 'note.txt');
    const originalOpen = fs.open.bind(fs);
    const close = vi.fn();
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const originalClose = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        close();
        await originalClose();
      });
      if (failure === 'replace') {
        await fs.rename(target, `${target}.old`);
        await fs.writeFile(target, 'replacement');
      } else {
        vi.spyOn(handle, 'read').mockRejectedValue(new Error('read failed'));
      }
      return handle;
    });
    await expect(readSource(source)).rejects.toThrow(failure === 'replace' ? 'document changed' : 'read failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('reuses one canonical alias and root-relative path for alternate paths and symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'docs'));
    await fs.writeFile(path.join(root, 'docs', 'design.png'), 'image');
    await fs.symlink(path.join(root, 'docs', 'design.png'), path.join(root, 'shortcut.png'));
    const registry = registryFor(root);
    const opened = await registry.open('docs/design.png', undefined, 'review');
    expect(opened).toMatchObject({ path: 'docs/design.png', alias: 'review', status: 'opening', reused: false });
    expect(await registry.open('shortcut.png', undefined, 'other')).toMatchObject({
      path: 'docs/design.png',
      alias: 'review',
      reused: true,
    });
    expect(await registry.open('docs/./design.png')).toMatchObject({ alias: 'review', reused: true });
    expect(registry.describe().canvases).toEqual([{ alias: 'review', path: 'docs/design.png', status: 'opening' }]);
    await expect(registry.open('docs/../shortcut.png', undefined, 'review')).resolves.toMatchObject({
      alias: 'review',
    });
    await fs.writeFile(path.join(root, 'another.png'), 'other');
    await expect(registry.open('another.png', undefined, 'review')).rejects.toThrow('already names');
    await expect(registry.open('../outside.png')).rejects.toThrow('outside');
    registry.dispose();
  });

  it('digests the bytes read on both new and reused opens without changing the alias', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    const target = path.join(root, 'note.txt');
    const original = Buffer.from([0xff, 0x00, 0x61]);
    await fs.writeFile(target, original);
    const registry = registryFor(root);
    const opened = await registry.open('note.txt', undefined, 'review');
    expect(opened).toMatchObject({
      sourceSha256: createHash('sha256').update(original).digest('hex'),
      byteLength: original.byteLength,
      reused: false,
    });
    const replacement = Buffer.from([0xfe, 0x00, 0x61]);
    await fs.writeFile(target, replacement);
    expect(await registry.open('note.txt', undefined, 'other')).toMatchObject({
      alias: 'review',
      sourceSha256: createHash('sha256').update(replacement).digest('hex'),
      byteLength: replacement.byteLength,
      reused: true,
    });
    expect(opened.sourceSha256).toBe(createHash('sha256').update(original).digest('hex'));
    registry.dispose();
  });

  it('describes the one live canvas without an alias when another has only disconnected', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    await fs.writeFile(path.join(root, 'a.png'), 'a');
    await fs.writeFile(path.join(root, 'b.png'), 'b');
    const registry = registryFor(root);
    await registry.open('a.png', undefined, 'gone');
    await registry.open('b.png', undefined, 'live');
    for (const alias of ['gone', 'live']) {
      const owner = registry.bridge(alias).register('browser', 1);
      registry
        .bridge(alias)
        .catalog('browser', 1, owner.ownerToken, [
          { name: 'inspect', label: 'Inspect', description: 'Inspect', inputSchema: { type: 'object' } },
        ]);
    }
    expect(registry.describe('gone').status).toBe('ready');
    // The tab went away but the canvas was never closed, as when a browser drops.
    registry.bridge('gone').disconnect('browser', 1);
    expect(registry.describe('gone').status).toBe('unavailable');
    const described = registry.describe();
    expect(described.alias).toBe('live');
    expect(described.tools.map((tool) => tool.name)).toEqual(['inspect']);
    registry.dispose();
  });
  it('isolates same-named capabilities, tokens, and close across canvases', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    await fs.writeFile(path.join(root, 'a.png'), 'a');
    await fs.writeFile(path.join(root, 'b.png'), 'b');
    const registry = registryFor(root);
    await registry.open('a.png', undefined, 'first');
    await registry.open('b.png', undefined, 'second');
    for (const alias of ['first', 'second']) {
      const owner = registry.bridge(alias).register('browser', 1);
      registry
        .bridge(alias)
        .catalog('browser', 1, owner.ownerToken, [
          { name: 'inspect', label: 'Inspect', description: 'Inspect', inputSchema: { type: 'object' } },
        ]);
    }
    const first = registry.describe('first');
    const second = registry.describe('second');
    expect(first.catalogToken).not.toBe(second.catalogToken);
    expect(first.tools.map((tool) => tool.name)).toEqual(['inspect']);
    expect(second.tools.map((tool) => tool.name)).toEqual(['inspect']);
    await expect(
      registry.invoke({ alias: 'second', catalogToken: first.catalogToken, name: 'inspect', arguments: {} }),
    ).rejects.toThrow('catalog changed');
    expect(registry.describe().catalogToken).toBe('');
    registry.close('first');
    expect(registry.describe('first').status).toBe('unavailable');
    expect(registry.describe('second').status).toBe('ready');
    expect(await registry.open('a.png', undefined, 'first')).toMatchObject({ status: 'opening', reused: true });
    registry.close('first');
    // Reopening moved 'first' behind 'second' in recency order.
    expect(registry.describe().canvases).toEqual([
      { alias: 'second', path: 'b.png', status: 'ready' },
      { alias: 'first', path: 'a.png', status: 'unavailable' },
    ]);
    expect(() =>
      registry.invoke({ alias: 'first', catalogToken: first.catalogToken, name: 'inspect', arguments: {} }),
    ).toThrow('closed');
    registry.dispose();
  });

  it('reclaims a closed canvas slot first at the conversation cap', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    await Promise.all(
      Array.from({ length: 33 }, (_, index) => fs.writeFile(path.join(root, `file-${index}.png`), `${index}`)),
    );
    const registry = registryFor(root);
    for (let index = 0; index < 32; index++) await registry.open(`file-${index}.png`, undefined, `canvas-${index}`);

    registry.close('canvas-5');
    await expect(registry.open('file-32.png', undefined, 'canvas-32')).resolves.toMatchObject({
      alias: 'canvas-32',
      reused: false,
    });
    const aliases = registry.describe().canvases?.map((canvas) => canvas.alias);
    expect(aliases).toHaveLength(32);
    expect(aliases).toContain('canvas-0');
    expect(aliases).not.toContain('canvas-5');
    expect(() => registry.describe('canvas-5')).toThrow('Unknown Author canvas');
    registry.dispose();
  });

  it('evicts the least recently opened canvas at the cap and retires its alias', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    roots.push(root);
    await Promise.all(
      Array.from({ length: 34 }, (_, index) => fs.writeFile(path.join(root, `file-${index}.png`), `${index}`)),
    );
    const registry = registryFor(root);
    const changes = vi.fn();
    registry.onChange(changes);
    for (let index = 0; index < 32; index++) await registry.open(`file-${index}.png`);
    // Reopening file-0 makes it the most recent, so file-1 is the oldest.
    await registry.open('file-0.png');
    await expect(registry.open('missing.png')).rejects.toThrow();
    expect(registry.openCanvases()).toHaveLength(32);
    const evictedBridge = registry.bridge('file-1');
    const owner = evictedBridge.register('browser', 1);

    await expect(registry.open('file-32.png')).resolves.toMatchObject({ alias: 'file-32', reused: false });
    expect(changes).toHaveBeenCalledTimes(34);
    const open = registry.openCanvases();
    expect(open).toHaveLength(32);
    expect(open[0]).toEqual({ alias: 'file-2', path: 'file-2.png' });
    expect(open.at(-2)).toEqual({ alias: 'file-0', path: 'file-0.png' });
    expect(open.at(-1)).toEqual({ alias: 'file-32', path: 'file-32.png' });
    expect(() => evictedBridge.catalog('browser', 1, owner.ownerToken, [])).toThrow();
    expect(() => registry.describe('file-1')).toThrow('closed to make room for newer canvases. Reopen file-1.png');
    expect(() => registry.close('file-1')).not.toThrow();

    // The evicted file gets its alias back; the next eviction retires file-2.
    await expect(registry.open('file-1.png')).resolves.toMatchObject({ alias: 'file-1', reused: false });
    expect(() => registry.describe('file-2')).toThrow('closed to make room');
    registry.dispose();
  });

  it('opens the session artifact folder by prefix or absolute path, and nothing else outside', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-canvas-'));
    const agent = await fs.mkdtemp(path.join(os.tmpdir(), 'po-author-agent-'));
    roots.push(root, agent);
    const artifacts = path.join(agent, 'po-artifacts', 'session-1');
    await fs.mkdir(artifacts, { recursive: true });
    await fs.writeFile(path.join(artifacts, 'slides.html'), '<h1>hi</h1>');
    await fs.writeFile(path.join(agent, 'secret.txt'), 'no');
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, 'wrong-process-store');
    try {
      const registry = registryFor(root, 'session-1', { HOME: root, PI_CODING_AGENT_DIR: agent });
      await expect(registry.open('artifact:slides.html')).resolves.toMatchObject({
        path: 'artifact:slides.html',
        alias: 'slides',
        reused: false,
      });
      await expect(registry.open(path.join(artifacts, 'slides.html'))).resolves.toMatchObject({
        path: 'artifact:slides.html',
        reused: true,
      });
      await expect(registry.open('artifact:../secret.txt')).rejects.toThrow('Invalid artifact path');
      await expect(registry.open(path.join(agent, 'secret.txt'))).rejects.toThrow('relative document path');
      const otherArtifacts = path.join(root, 'other-agent', 'po-artifacts', 'session-1');
      await fs.mkdir(otherArtifacts, { recursive: true });
      await fs.writeFile(path.join(otherArtifacts, 'slides.html'), 'other session');
      const other = registryFor(root, 'session-1', {
        HOME: root,
        PI_CODING_AGENT_DIR: path.join(root, 'other-agent'),
      });
      await expect(other.open('artifact:slides.html')).resolves.toMatchObject({ byteLength: 13 });
      await expect(other.open(path.join(artifacts, 'slides.html'))).rejects.toThrow('relative document path');
      other.dispose();
      registry.dispose();
      await expect(registryFor(root).open('artifact:slides.html')).rejects.toThrow('need a session');
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});
