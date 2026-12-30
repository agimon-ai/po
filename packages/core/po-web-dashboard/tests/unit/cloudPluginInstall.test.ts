// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: transport.fetch },
  fetchWithStepUp: transport.fetch,
}));

import { ReviewedRuntimeInstall } from '../../src/web/features/plugins/ReviewedRuntimeInstall';
import { installReviewedRuntime, readReviewedRuntime } from '../../src/web/lib/pluginMarketplaceApi';

const release = 'a'.repeat(64);
const grant = 'b'.repeat(64);
const review = {
  release,
  grant,
  name: 'Po Feedback',
  version: '1.0.0',
  publisher: 'Agimon',
  organization: 'org-1',
  description: 'Adds questions and choices so Po can ask people for feedback.',
  capabilities: ['feedback.request'] as ['feedback.request'],
  browser: { sha256: 'c'.repeat(64) },
};
const roots: ReturnType<typeof createRoot>[] = [];
const json = (value: unknown, status = 200) => Response.json(value, { status });
const button = (name: string) => [...document.querySelectorAll('button')].find((item) => item.textContent === name)!;
const closed = vi.fn();
const installed = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function mount(nextRelease = release, organization = 'org-1') {
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const render = async (value = nextRelease) => {
    await act(async () =>
      root.render(
        createElement(ReviewedRuntimeInstall, {
          release: value,
          organization,
          onClose: closed,
          onInstalled: installed,
        }),
      ),
    );
  };
  await render();
  return render;
}

it('reads the authenticated release first and writes exact acceptance only on Install', async () => {
  transport.fetch.mockResolvedValueOnce(json(review)).mockResolvedValueOnce(json({ release, grant }));
  await mount();
  expect(transport.fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(transport.fetch.mock.calls[0]![1].body)).toEqual({ action: 'review-release', release });
  expect(document.body.textContent).toContain('Available to this organization');
  await act(async () => button('Install').click());
  expect(transport.fetch).toHaveBeenLastCalledWith(
    '/api/settings/reviewed-runtime-plugins',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ action: 'install-release', release, grant, acceptedCapabilities: ['feedback.request'] }),
    }),
  );
  expect(installed).toHaveBeenCalledTimes(1);
});

it.each(['Cancel', 'Escape'])('%s closes without any installation request', async (action) => {
  transport.fetch.mockResolvedValueOnce(json(review));
  await mount();
  if (action === 'Cancel') await act(async () => button('Cancel').click());
  else await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(closed).toHaveBeenCalledTimes(1);
  expect(transport.fetch).toHaveBeenCalledTimes(1);
  expect(installed).not.toHaveBeenCalled();
});

it.each([
  { ...review, capabilities: ['filesystem.write'] },
  { ...review, capabilities: ['feedback.request', 'feedback.request'] },
  { ...review, grant: 'not-a-digest' },
  { ...review, release: 'd'.repeat(64) },
  { ...review, organization: 'another-org' },
])('does not offer Install for an unsupported or mismatched review', async (value) => {
  transport.fetch.mockResolvedValueOnce(json(value));
  await mount();
  expect(button('Install')).toBeUndefined();
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(transport.fetch).toHaveBeenCalledTimes(1);
});

it('ignores a review that resolves after cancellation', async () => {
  let finish!: (value: Response) => void;
  transport.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount();
  await act(async () => button('Cancel').click());
  await act(async () => finish(json(review)));
  expect(closed).toHaveBeenCalledTimes(1);
  expect(button('Install')).toBeUndefined();
  expect(transport.fetch).toHaveBeenCalledTimes(1);
});

it('does not offer Install when the backend is unavailable', async () => {
  transport.fetch.mockResolvedValueOnce(json({ error: 'Cloud runtime installation is unavailable.' }, 404));
  await mount();
  expect(button('Install')).toBeUndefined();
  expect(document.body.textContent).toContain('Cloud runtime installation is unavailable.');
});

it('drops a late response when the chosen release changes', async () => {
  let finish!: (value: Response) => void;
  transport.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const render = await mount();
  const next = 'd'.repeat(64);
  transport.fetch.mockResolvedValueOnce(json({ ...review, release: next, version: '2.0.0' }));
  await render(next);
  await act(async () => finish(json(review)));
  expect(document.body.textContent).toContain('Version 2.0.0');
  expect(document.body.textContent).not.toContain('Version 1.0.0');
  transport.fetch.mockResolvedValueOnce(json({ release: next, grant }));
  await act(async () => button('Install').click());
  expect(JSON.parse(transport.fetch.mock.calls[2]![1].body).release).toBe(next);
});

it('requires a new review after a stale acceptance and cannot retry the old grant', async () => {
  transport.fetch.mockResolvedValueOnce(json(review)).mockResolvedValueOnce(json({ error: 'Review changed.' }, 422));
  await mount();
  await act(async () => button('Install').click());
  expect(button('Install')).toBeUndefined();
  expect(document.body.textContent).toContain('review the plugin again');
  expect(installed).not.toHaveBeenCalled();
  expect(transport.fetch).toHaveBeenCalledTimes(2);
});

it('admits only one write while Install is pending', async () => {
  let finish!: (value: Response) => void;
  transport.fetch.mockResolvedValueOnce(json(review)).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount();
  await act(async () => {
    button('Install').click();
    button('Install').click();
  });
  expect(transport.fetch).toHaveBeenCalledTimes(2);
  expect(button('Cancel').disabled).toBe(true);
  await act(async () => finish(json({ release, grant })));
  expect(installed).toHaveBeenCalledTimes(1);
});

it('rejects invalid digest input without a request and validates acceptance again', async () => {
  expect((await readReviewedRuntime('invalid')).ok).toBe(false);
  expect(
    (await installReviewedRuntime({ ...review, capabilities: ['unknown'] as unknown as ['feedback.request'] })).ok,
  ).toBe(false);
  expect(transport.fetch).not.toHaveBeenCalled();
});
