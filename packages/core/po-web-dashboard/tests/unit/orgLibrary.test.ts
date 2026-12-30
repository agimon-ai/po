// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { OrgLibraryViewProps } from '../../src/web/features/plugins/OrgLibraryView';

const api = vi.hoisted(() => ({
  read: vi.fn(),
  change: vi.fn(),
  upload: vi.fn(),
  cloud: true,
  view: undefined as OrgLibraryViewProps | undefined,
}));
vi.mock('../../src/web/lib/selfHostShell', () => ({ isSelfHostShell: () => api.cloud, teamPageUrl: () => undefined }));
vi.mock('../../src/web/lib/orgLibraryApi', async (original) => ({
  ...(await original<typeof import('../../src/web/lib/orgLibraryApi')>()),
  readOrgLibrary: api.read,
  changeOrgLibrary: api.change,
  uploadOrgLibrary: api.upload,
}));
vi.mock('../../src/web/features/plugins/OrgLibraryView', () => ({
  OrgLibraryView: (props: OrgLibraryViewProps) => {
    api.view = props;
    return null;
  },
}));
import { OrgLibrary } from '../../src/web/features/plugins/OrgLibrary';

const pin = {
  org: 'org-a',
  name: 'plugin',
  version: '1.0.0',
  sha256: 'a'.repeat(64),
  integrity: 'sha512-YQ==',
  size: 42,
  kind: 'agent',
  uploader: 'member-1',
  removed: false,
  enabled: false,
  cloud: { status: 'desktop-only', reason: 'Cloud agent resources are disabled.' },
};
const snapshot = { org: 'org-a', orgName: 'Team A', role: 'owner', releases: [pin], offline: false };
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  api.cloud = true;
  api.view = undefined;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const mount = async () => {
  await act(async () => root.render(createElement(OrgLibrary)));
};

it('maps actual destination and metadata, and confirms only the selected exact pin', async () => {
  api.read.mockResolvedValue(snapshot);
  api.change.mockResolvedValue(undefined);
  await mount();
  expect(api.view?.orgName).toBe('Team A');
  expect(api.view?.releases[0]).toMatchObject({
    name: pin.name,
    version: pin.version,
    enabled: false,
    desktop: false,
    publisher: pin.uploader,
    reason: pin.cloud.reason,
  });
  expect(api.view?.releases[0]?.description).toBeUndefined();
  await act(async () => api.view!.onReview('enable', api.view!.releases[0]));
  expect(api.change).not.toHaveBeenCalled();
  await act(async () => api.view!.onConfirm());
  expect(api.change).toHaveBeenCalledExactlyOnceWith('cloud', 'enable', pin);
});
it('keeps last verified releases and selection after refresh failure, but disallows writes', async () => {
  api.read.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('Offline'));
  await mount();
  await act(async () => api.view!.onReview('enable', api.view!.releases[0]));
  const selected = api.view!.selected;
  await act(async () => api.view!.onRetry());
  expect(api.view!.releases).toHaveLength(1);
  expect(api.view!.selected).toEqual(selected);
  expect(api.view!.state).toBe('error');
  expect(api.view!.canActivate).toBe(false);
  await act(async () => api.view!.onConfirm());
  expect(api.change).not.toHaveBeenCalled();
});
it('separates activation disable from library removal and waits for confirmation to refresh', async () => {
  api.read.mockResolvedValue(snapshot);
  api.change.mockRejectedValueOnce(new Error('Forbidden'));
  await mount();
  await act(async () => api.view!.onReview('remove-library', api.view!.releases[0]));
  await act(async () => api.view!.onConfirm());
  expect(api.change).toHaveBeenCalledWith('cloud', 'remove', pin);
  expect(api.view!.releases[0]?.removed).toBe(false);
  expect(api.view!.notice).toBe('Forbidden');
  expect(api.view!.review).toBe('remove-library');
});
it('desktop is a separate destination and offline data never authorizes changes', async () => {
  api.cloud = false;
  api.read.mockResolvedValue({ ...snapshot, role: 'member', offline: true });
  await mount();
  expect(api.read).toHaveBeenCalledWith('desktop');
  expect(api.view!.environment).toBe('desktop');
  expect(api.view!.libraryActions).toBe(false);
  expect(api.view!.canActivate).toBe(false);
  await act(async () => api.view!.onReview('upload'));
  expect(api.view!.review).toBeNull();
});

it('reviews an explicitly chosen replacement without selecting a latest version or changing the existing pin', async () => {
  const active = { ...pin, enabled: true };
  const replacement = { ...pin, version: '2.0.0', sha256: 'b'.repeat(64) };
  api.read.mockResolvedValue({ ...snapshot, releases: [active, replacement] });
  api.change.mockResolvedValue(undefined);
  await mount();
  await act(async () => api.view!.onReview('enable', api.view!.releases[1]));
  expect(api.view!.review).toBe('update');
  expect(api.view!.selected.version).toBe('1.0.0');
  expect(api.view!.selected.update?.version).toBe('2.0.0');
  expect(api.change).not.toHaveBeenCalled();
  await act(async () => api.view!.onConfirm());
  expect(api.change).toHaveBeenCalledExactlyOnceWith('cloud', 'enable', replacement);
});

it('offers the newer upload on an enabled card, skips removed ones, and still waits for confirmation', async () => {
  const active = { ...pin, enabled: true };
  const newer = { ...pin, version: '2.0.0', sha256: 'b'.repeat(64) };
  const removed = { ...pin, version: '3.0.0', sha256: 'c'.repeat(64), removed: true };
  api.read.mockResolvedValue({ ...snapshot, releases: [active, newer, removed] });
  api.change.mockResolvedValue(undefined);
  await mount();
  expect(api.view!.releases[0]?.update?.version).toBe('2.0.0');
  expect(api.view!.releases[1]?.update).toBeUndefined();
  await act(async () => api.view!.onReview('update', api.view!.releases[0]));
  expect(api.change).not.toHaveBeenCalled();
  await act(async () => api.view!.onConfirm());
  expect(api.change).toHaveBeenCalledExactlyOnceWith('cloud', 'enable', newer);
});

it('clears stale org, pins and reviews when Desktop reports signed out, without allowing mutations', async () => {
  api.cloud = false;
  api.read.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(null);
  await mount();
  await act(async () => api.view!.onReview('enable', api.view!.releases[0]));
  expect(api.view!.review).toBe('enable');
  await act(async () => api.view!.onRetry());
  expect(api.view).toMatchObject({
    state: 'signed-out',
    orgName: '',
    releases: [],
    review: null,
    selected: { id: '' },
    canActivate: false,
    libraryActions: false,
    confirmDisabled: true,
  });
  expect(api.view!.notice).toBeUndefined();
  await act(async () => api.view!.onReview('enable', { ...api.view!.selected, id: 'stale' }));
  await act(async () => api.view!.onConfirm());
  expect(api.view!.review).toBeNull();
  expect(api.change).not.toHaveBeenCalled();
  expect(api.upload).not.toHaveBeenCalled();
});

it('renders an initially signed-out Desktop as signed-out rather than ready or failed', async () => {
  api.cloud = false;
  api.read.mockResolvedValue(null);
  await mount();
  expect(api.view!.state).toBe('signed-out');
  expect(api.view!.notice).toBeUndefined();
  expect(api.view!.canActivate).toBe(false);
});
