import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { LiveBrowseService } from '@agimon-ai/po-core/liveDesktop';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { BROWSE_CONTRACT, PO_BROWSE_SERVICE as FROM_INDEX } from '../../../src/exports';
import { PO_BROWSE_SERVICE as FROM_CONTRACT } from '../../../src/exports/contract';
import { createBrowseService } from '../../../src/services/browse';
import type { PoBrowseSession } from '../../../src/services/browse/type';

function run(): PoCodemodeRun {
  return { sessionId: 's1', signal: new AbortController().signal, onDispose: vi.fn() };
}

describe('po/browse service', () => {
  it('publishes the same service key from the contract subpath and the package index', () => {
    expect(FROM_CONTRACT).toBe('po/browse');
    expect(FROM_INDEX).toBe(FROM_CONTRACT);
    expect(BROWSE_CONTRACT.name).toBe(FROM_CONTRACT);
  });

  it('classifies access without binding and refuses unverified window metadata', async () => {
    const bind = vi.fn();
    const service: LiveBrowseService<PoCodemodeRun, PoBrowseSession> = createBrowseService(bind);
    expect(service.resolveAccess('snapshot')).toEqual({ effect: 'read' });
    expect(service.resolveAccess('click')).toEqual({ effect: 'write' });
    expect(service.resolveAccess('unknown')).toEqual({ effect: 'write' });
    expect(await service.inspectOwnedPageMeta(run(), 'unverified')).toBeUndefined();
    expect(bind).not.toHaveBeenCalled();
  });
  it('is provided to other extensions and binds the caller own run', async () => {
    const session = { snapshot: vi.fn() } as unknown as PoBrowseSession;
    const bind = vi.fn((_run: PoCodemodeRun) => session);
    const scope = await PoServerScope.open('session');
    const release = await scope.bind(BROWSE_CONTRACT, createBrowseService(bind));
    const mine = run();

    const service = scope.resolve(BROWSE_CONTRACT);
    expect(service).toBeDefined();
    expect(service!.bind(mine)).toBe(session);
    expect(bind).toHaveBeenCalledWith(mine);

    await release();
    expect(scope.resolve(BROWSE_CONTRACT)).toBeUndefined();
    await scope.dispose();
  });

  it('is unavailable until the browser provides it', async () => {
    const scope = await PoServerScope.open('session');
    expect(scope.resolve(BROWSE_CONTRACT)).toBeUndefined();
    await scope.dispose();
  });
});
