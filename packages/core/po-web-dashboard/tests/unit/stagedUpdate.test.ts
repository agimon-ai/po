// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StagedUpdate } from '../../src/web/components/StagedUpdate';
import { webPluginCompositionStore } from '../../src/web/lib/pluginCompositions';
import { sealedHttpSession } from '../../src/web/lib/sealedSession';
import { applyStagedUpdate } from '../../src/web/lib/stagedUpdate';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLElement;
const setStaged = (stagedUpdate: boolean) =>
  webPluginCompositionStore.setState((state) => ({ ...state, stagedUpdate }));
const button = () => container.querySelector('button');
const render = (onApply: () => Promise<void>) =>
  act(async () =>
    root.render(
      createElement(StagedUpdate, {
        onApply,
        children: ({ label, apply }) => createElement('button', { 'aria-label': label, onClick: apply }),
      }),
    ),
  );

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  setStaged(false);
  vi.restoreAllMocks();
});

describe('staged update control', () => {
  it('appears only while the host holds a staged update', async () => {
    await render(async () => {});
    expect(button()).toBeNull();
    await act(async () => setStaged(true));
    expect(button()?.getAttribute('aria-label')).toBe('Update ready. Apply and reload');
    await act(async () => setStaged(false));
    expect(button()).toBeNull();
  });

  it('applies once, stays visible while applying, and offers a retry after a failure', async () => {
    let fail!: (error: Error) => void;
    const onApply = vi.fn(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    setStaged(true);
    await render(onApply);
    await act(async () => button()!.click());
    await act(async () => button()!.click());
    expect(onApply).toHaveBeenCalledOnce();
    await act(async () => setStaged(false));
    expect(button()?.getAttribute('aria-label')).toBe('Applying update');

    await act(async () => setStaged(true));
    await act(async () => fail(new Error('refused')));
    expect(button()?.getAttribute('aria-label')).toBe('Update failed. Try again');
    await act(async () => button()!.click());
    expect(onApply).toHaveBeenCalledTimes(2);
  });

  it('reloads the page only after the host applied the update', async () => {
    const reload = vi.fn();
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(applyStagedUpdate(reload)).rejects.toThrow('500');
    expect(reload).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(Response.json({ ok: true }));
    await applyStagedUpdate(reload);
    expect(fetch).toHaveBeenLastCalledWith('/api/staged-update/apply', { method: 'POST' });
    expect(reload).toHaveBeenCalledOnce();
  });
});
