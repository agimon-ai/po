import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import type { AuthorCatalog } from '../../src/services/authorCatalog/type';
import { createAuthorGuides } from '../../src/services/authorGuides';
import { createAuthorService } from '../../src/services/authorService';
import type { PoAuthorService } from '../../src/services/authorService/type';

const GUIDE = 'codemode-how-to-author-diagram';

/** A catalog whose describe reports the canvases the session has open right now. */
function catalogWith(open: () => readonly { alias: string; path: string }[]): AuthorCatalog {
  return {
    open: vi.fn(async (path: string) => ({ path, byteLength: 0 })),
    describe: vi.fn(async () => ({
      catalogToken: 'token',
      tools: [],
      canvases: open().map((canvas) => ({ ...canvas, status: 'ready' as const })),
    })),
    execute: vi.fn(async (input) => ({ catalogToken: input.catalogToken, name: input.name, result: null })),
  };
}

/** What a third-party plugin's session root does: inject po/author softly and register its type with a guide. */
function registerDiagramPlugin(service: PoAuthorService | undefined): () => void {
  const registration = service?.registerCanvasType({
    type: 'diagram',
    match: (path) => path.toLowerCase().endsWith('.diagram'),
    guide: {
      name: GUIDE,
      description: 'Edit a .diagram canvas through webmcp.',
      kind: 'skill',
      read: () => '# Diagram',
    },
  });
  return () => registration?.dispose();
}

async function liveGuides(service: PoAuthorService): Promise<readonly string[]> {
  const snapshot = await service.describe(new AbortController().signal);
  return (snapshot.canvases ?? []).flatMap((canvas) => (canvas.guide === undefined ? [] : [canvas.guide]));
}

describe('a third-party canvas type through po/author', () => {
  it('names its guide only while a matching canvas is open', async () => {
    let open: { alias: string; path: string }[] = [];
    const service = createAuthorService(catalogWith(() => open));
    const listener = vi.fn();
    service.subscribe(listener);
    const dispose = registerDiagramPlugin(service);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(service.openCanvases()).toEqual([]);
    expect(await liveGuides(service)).toEqual([]);

    open = [{ alias: 'flow', path: 'x.diagram' }];
    service.changed(open);
    expect(service.openCanvases()).toEqual([{ alias: 'flow', path: 'x.diagram', type: 'diagram' }]);
    expect(await liveGuides(service)).toEqual([GUIDE]);

    open = [];
    service.changed(open);
    expect(service.openCanvases()).toEqual([]);
    expect(await liveGuides(service)).toEqual([]);

    dispose();
    open = [{ alias: 'flow', path: 'x.diagram' }];
    service.changed(open);
    expect(service.openCanvases()[0]?.type).toBe('opaque');
    expect(await liveGuides(service)).toEqual([]);
  });

  it('registers its guide through registerResource while x.diagram is open, and disposes it after close', async () => {
    const live = new Map<string, PoHeadlessResource>();
    const agent = {
      registerResource(resource: PoHeadlessResource) {
        live.set(resource.name, resource);
        return { dispose: () => void live.delete(resource.name) };
      },
      registerHook: () => ({ dispose() {} }),
    };
    const service = createAuthorService(catalogWith(() => []));
    const guides = createAuthorGuides(agent, service);
    const dispose = registerDiagramPlugin(service);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    service.changed([{ alias: 'flow', path: 'x.diagram' }]);
    await settle();
    expect(live.get(GUIDE)).toMatchObject({ name: GUIDE, kind: 'skill' });
    expect(await live.get(GUIDE)!.read({} as never)).toBe('# Diagram');

    service.changed([]);
    await settle();
    expect(live.has(GUIDE)).toBe(false);
    // Only the idle base guide stays, unpinned, so the namespace guide resolves without a canvas.
    expect([...live.keys()]).toEqual(['codemode-how-to-author']);
    dispose();
    guides.dispose();
  });

  it('mounts without Author: the soft inject leaves the plugin working', () => {
    expect(() => registerDiagramPlugin(undefined)()).not.toThrow();
  });
});
