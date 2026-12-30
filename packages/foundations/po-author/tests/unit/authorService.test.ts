import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import type { AuthorCatalog } from '../../src/services/authorCatalog/type';
import { createAuthorService } from '../../src/services/authorService';

const catalog = (): AuthorCatalog => ({
  open: vi.fn(async (path: string) => ({ path, byteLength: 0 })),
  describe: vi.fn(async () => ({
    catalogToken: '',
    tools: [],
    canvases: [
      { alias: 'notes', path: 'notes.md', status: 'ready' as const },
      { alias: 'clip', path: 'clip.mp4', status: 'opening' as const },
      { alias: 'flow', path: 'x.diagram', status: 'ready' as const },
    ],
  })),
  execute: vi.fn(async (input) => ({ catalogToken: input.catalogToken, name: input.name, result: null })),
});

const guide = (name: string, kind: 'skill' | 'prompt' = 'skill') => ({ name, kind, read: () => '' });

describe('the po/author service', () => {
  it('checks plugin types before built-in kinds', () => {
    const service = createAuthorService(catalog());
    expect(service.typeForPath('notes.md')).toBe('markdown');
    service.registerCanvasType({ type: 'notes', match: (path) => path.endsWith('.md') });
    expect(service.typeForPath('notes.md')).toBe('notes');
    expect(service.typeForPath('a.csv')).toBe('csv');
  });

  it.each([
    [{ type: 'Bad', match: () => false }, /Invalid/u],
    [{ type: '1x', match: () => false }, /Invalid/u],
    [{ type: 'markdown', match: () => false }, /already registered/u],
    [{ type: 'diagram', match: () => false, guide: guide('codemode-how-to-author-other') }, /guide/u],
    [{ type: 'diagram', match: () => false, guide: guide('codemode-how-to-author-diagram', 'prompt') }, /guide/u],
  ])('refuses an invalid registration %#', (entry, message) => {
    expect(() => createAuthorService(catalog()).registerCanvasType(entry)).toThrow(message);
  });

  it('refuses a duplicate plugin type until the first is disposed', () => {
    const service = createAuthorService(catalog());
    const first = service.registerCanvasType({ type: 'diagram', match: () => false });
    expect(() => service.registerCanvasType({ type: 'diagram', match: () => false })).toThrow(/already/u);
    first.dispose();
    expect(() => service.registerCanvasType({ type: 'diagram', match: () => false })).not.toThrow();
  });

  it('returns open canvases to their built-in type when a plugin type is disposed', () => {
    const service = createAuthorService(catalog());
    service.changed([{ alias: 'flow', path: 'x.diagram' }]);
    expect(service.openCanvases()).toEqual([{ alias: 'flow', path: 'x.diagram', type: 'opaque' }]);
    const registration = service.registerCanvasType({ type: 'diagram', match: (path) => path.endsWith('.diagram') });
    expect(service.openCanvases()[0]?.type).toBe('diagram');
    registration.dispose();
    expect(service.openCanvases()[0]?.type).toBe('opaque');
  });

  it('notifies subscribers once per change and stops after unsubscribe', () => {
    const service = createAuthorService(catalog());
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    service.changed([{ alias: 'notes', path: 'notes.md' }]);
    expect(listener).toHaveBeenCalledTimes(1);
    const registration = service.registerCanvasType({ type: 'diagram', match: () => false });
    expect(listener).toHaveBeenCalledTimes(2);
    registration.dispose();
    registration.dispose();
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    service.changed([]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('treats a throwing match as no match and warns once per type', () => {
    const warn = vi.fn();
    const service = createAuthorService(catalog(), { warn });
    service.registerCanvasType({
      type: 'broken',
      match: () => {
        throw new Error('boom');
      },
    });
    expect(service.typeForPath('a.md')).toBe('markdown');
    expect(service.typeForPath('b.md')).toBe('markdown');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('names each canvas type and its guide in describe', async () => {
    const source = catalog();
    const service = createAuthorService(source);
    service.registerCanvasType({
      type: 'diagram',
      match: (path) => path.endsWith('.diagram'),
      guide: guide('codemode-how-to-author-diagram'),
    });
    const snapshot = await service.describe();
    expect(snapshot.canvases).toEqual([
      { alias: 'notes', path: 'notes.md', status: 'ready', type: 'markdown', guide: 'codemode-how-to-author-markdown' },
      { alias: 'clip', path: 'clip.mp4', status: 'opening', type: 'video' },
      { alias: 'flow', path: 'x.diagram', status: 'ready', type: 'diagram', guide: 'codemode-how-to-author-diagram' },
    ]);
    await service.open('a.md');
    expect(source.open).toHaveBeenCalledWith('a.md', undefined, undefined);
  });

  describe('previews', () => {
    const provider = (id: string, render: () => Promise<unknown>, match = (_path: string, _type: string) => true) => ({
      id,
      match,
      render: render as never,
    });

    async function withSession<T>(run: (cwd: string, artifacts: string, env: Record<string, string>) => Promise<T>) {
      const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'author-service-preview-')));
      const cwd = path.join(home, 'workspace');
      const environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
      const artifacts = path.join(environment.PI_CODING_AGENT_DIR, 'po-artifacts', 's1');
      try {
        await fs.mkdir(cwd, { recursive: true });
        await fs.mkdir(artifacts, { recursive: true });
        await fs.writeFile(path.join(cwd, 'notes.md'), '# Workspace');
        await fs.writeFile(path.join(artifacts, 'review.md'), '# Artifact');
        await fs.writeFile(path.join(home, 'outside.md'), '# Outside');
        return await run(cwd, artifacts, environment);
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    }

    it('admits workspace and session artifact files through the session access', async () => {
      await withSession(async (cwd, artifacts, environment) => {
        const service = createAuthorService(catalog(), {
          preview: {
            path,
            guardedFiles: nodeGuardedFiles,
            fileSystem: createNodePlatform().env(cwd),
            cwd,
            sessionId: 's1',
            environment,
          },
        });
        await expect(service.renderPreview({ path: 'notes.md' })).resolves.toMatchObject({ text: '# Workspace' });
        await expect(service.renderPreview({ path: 'artifact:review.md' })).resolves.toMatchObject({
          text: '# Artifact',
        });
        await expect(service.renderPreview({ path: path.join(artifacts, 'review.md') })).resolves.toMatchObject({
          text: '# Artifact',
        });
        await expect(service.renderPreview({ path: '../outside.md' })).resolves.toMatchObject({ kind: 'unavailable' });
      });
    });

    it('is unavailable without a session', async () => {
      await expect(createAuthorService(catalog()).renderPreview({ path: 'notes.md' })).resolves.toEqual({
        kind: 'unavailable',
        reason: 'Author previews need a session.',
      });
    });

    it('asks the newest provider first and lets it override a built-in kind', async () => {
      await withSession(async (cwd, _artifacts, environment) => {
        const service = createAuthorService(catalog(), {
          preview: { path, guardedFiles: nodeGuardedFiles, cwd, sessionId: 's1', environment },
        });
        service.registerPreviewProvider(provider('older', async () => ({ kind: 'custom', type: 'older', data: 1 })));
        const newer = service.registerPreviewProvider(
          provider('newer', async () => ({ kind: 'custom', type: 'newer', data: 2 })),
        );
        await expect(service.renderPreview({ path: 'notes.md' })).resolves.toEqual({
          kind: 'custom',
          type: 'newer',
          data: 2,
        });
        newer.dispose();
        newer.dispose();
        await expect(service.renderPreview({ path: 'notes.md' })).resolves.toMatchObject({ type: 'older' });
      });
    });

    it('hands match the canvas type, including a plugin type', async () => {
      const service = createAuthorService(catalog());
      const match = vi.fn((_path: string, type: string) => type === 'diagram');
      service.registerCanvasType({ type: 'diagram', match: (file) => file.endsWith('.diagram') });
      service.registerPreviewProvider(
        provider('diagram', async () => ({ kind: 'custom', type: 'd', data: null }), match),
      );
      await expect(service.renderPreview({ path: 'x.diagram' })).resolves.toMatchObject({ kind: 'custom' });
      await expect(service.renderPreview({ path: 'x.md' })).resolves.toMatchObject({ kind: 'unavailable' });
      expect(match).toHaveBeenCalledWith('x.diagram', 'diagram');
      expect(match).toHaveBeenCalledWith('x.md', 'markdown');
    });

    it('falls through a provider that resolves undefined', async () => {
      await withSession(async (cwd, _artifacts, environment) => {
        const service = createAuthorService(catalog(), {
          preview: { path, guardedFiles: nodeGuardedFiles, cwd, sessionId: 's1', environment },
        });
        const render = vi.fn(async () => undefined);
        service.registerPreviewProvider(provider('quiet', render));
        await expect(service.renderPreview({ path: 'notes.md', maxBytes: 4 })).resolves.toEqual({
          kind: 'text',
          text: '# Wo',
          language: 'markdown',
          truncated: true,
        });
        expect(render).toHaveBeenCalledWith({ path: 'notes.md', maxBytes: 4 }, expect.any(AbortSignal));
      });
    });

    it('falls back past a throwing provider and warns once per id', async () => {
      const warn = vi.fn();
      const service = createAuthorService(catalog(), { warn });
      service.registerPreviewProvider(provider('fallback', async () => ({ kind: 'custom', type: 'ok', data: 1 })));
      service.registerPreviewProvider(
        provider('broken', async () => {
          throw new Error('boom');
        }),
      );
      await expect(service.renderPreview({ path: 'a.md' })).resolves.toMatchObject({ type: 'ok' });
      await expect(service.renderPreview({ path: 'b.md' })).resolves.toMatchObject({ type: 'ok' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/'broken' failed to render: Error: boom/u);
    });

    it.each(['Bad', '1x', '', 'a'.repeat(33)])('refuses the invalid provider id %j', (id) => {
      expect(() => createAuthorService(catalog()).registerPreviewProvider(provider(id, async () => undefined))).toThrow(
        /Invalid/u,
      );
    });

    it('refuses a duplicate provider id until the first is disposed', () => {
      const service = createAuthorService(catalog());
      const first = service.registerPreviewProvider(provider('dup', async () => undefined));
      expect(() => service.registerPreviewProvider(provider('dup', async () => undefined))).toThrow(/already/u);
      first.dispose();
      expect(() => service.registerPreviewProvider(provider('dup', async () => undefined))).not.toThrow();
    });
  });
});
