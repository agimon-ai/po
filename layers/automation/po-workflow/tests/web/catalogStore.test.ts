import { afterEach, describe, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => ({ catalog: vi.fn() }));
vi.mock('../../generated/client', () => ({ api: { session: () => ({ catalog: request.catalog }) } }));
vi.mock('../../generated/client.native', () => ({ api: { session: () => ({ catalog: request.catalog }) } }));

import * as web from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore';
import * as native from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore.native';

describe.each([
  ['web', web],
  ['native', native],
])('%s workflow catalog refresh', (_name, { catalog, openCatalog, workflowCatalogChannel }) => {
  afterEach(() => {
    catalog.reset();
    request.catalog.mockReset();
  });

  const openWithPendingResponse = async () => {
    let resolveResponse: (value: unknown) => void = () => {};
    request.catalog.mockReturnValue(
      new Promise((resolve) => {
        resolveResponse = resolve;
      }),
    );
    workflowCatalogChannel.apply('s1', { cwd: '/initial', workflows: [] });
    openCatalog('s1');
    await vi.waitFor(() => expect(request.catalog).toHaveBeenCalledOnce());
    return async (cwd: string) => {
      resolveResponse({ ok: true, data: { cwd, workflows: [] } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
  };

  it('applies the response when no live update arrived', async () => {
    const respond = await openWithPendingResponse();
    await respond('/response');
    expect(catalog.select(catalog.store.state, 's1').cwd).toBe('/response');
  });

  it('keeps a live update that arrived before the response', async () => {
    const respond = await openWithPendingResponse();
    workflowCatalogChannel.apply('s1', { cwd: '/live', workflows: [] });
    await respond('/response');
    expect(catalog.select(catalog.store.state, 's1').cwd).toBe('/live');
  });
});
