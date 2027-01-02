// @vitest-environment jsdom
import {
  createApiClient,
  sessionApiAddress,
  useLocale,
  useT,
  setLocale,
  registerLocaleCatalog,
  resetLocaleForTests,
  type ApiTransport,
} from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ProfileOrganization } from '../../src/extensions/(frontend)/_components/ProfileOrganization';
import type { CheckInValues, NewProfileValues } from '../../src/extensions/(frontend)/_components/profileSocialTypes';
import { ProfileDashboardTile, ProfilePage } from '../../src/extensions/(frontend)/_components/ProfileSurfaces';
import { useProfileSocial, type ProfileSocialState } from '../../src/extensions/(frontend)/_lib/useProfileSocial';
import { routes } from '../../src/types/apiRoutes';

const summary = {
  name: 'writer',
  origin: 'repository',
  sourceId: 'file',
  kind: 'explicit',
  isDefault: true,
  editableSections: [],
  readOnlyReason: 'repository',
};
const catalog = {
  profiles: [summary],
  default: { name: 'writer', from: 'repository', available: true },
  readiness: 'ready',
};
const detail = { ...summary, envKeys: [], persona: [], revisions: {} };
const pathOf = (path: string) => new URL(path, 'http://localhost');

const roots: { unmount(): void }[] = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  await act(async () => {
    roots.splice(0).forEach((root) => root.unmount());
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  resetLocaleForTests();
});

async function mount(
  transport: ApiTransport,
  workspace: boolean,
  scriptsOpen = false,
  initialProfile?: string,
  organizationOpen = false,
) {
  const client = createApiClient(routes, {
    scopes: ['host', 'workspace'],
    basePath: 'profile',
    sessionAddress: sessionApiAddress,
    transport,
  });
  const { createRoot } = await vi.importActual<{
    createRoot: (container: Element) => { render(node: unknown): void; unmount(): void };
  }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let state: ProfileSocialState | undefined;
  // Stable references, as useApis memoizes them; a fresh scope client per render would refetch forever.
  const api = workspace ? client.workspace('ws-1') : client.host;
  function Probe() {
    state = useProfileSocial({
      api,
      hostApi: client.host,
      readOnly: workspace,
      initialProfile,
      organizationOpen,
      locale: useLocale(),
      t: useT(),
      scriptsOpen,
    });
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  return () => {
    if (!state) throw new Error('Profile social state was not rendered');
    return state;
  };
}

async function settle<T>(run: () => Promise<T> | undefined): Promise<T | undefined> {
  let outcome: T | undefined;
  await act(async () => {
    outcome = await run();
  });
  return outcome;
}

it('reads and writes a workspace profile’s memory and status on the workspace mount, and retries a failed load', async () => {
  let memoryReads = 0;
  let memoryWrites = 0;
  const hit = { id: 'm1', revision: 2, title: 'Tea', excerpt: 'Likes tea', origin: 'manual', updatedAt: 0 };
  const transport = vi.fn<ApiTransport>(async (path: string, init?: RequestInit) => {
    const { pathname } = pathOf(path);
    if (pathname.endsWith('/management/memory')) {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (init?.method === 'POST')
        return ++memoryWrites === 1
          ? Response.json({ error: 'Memory changed since it was read' }, { status: 409 })
          : Response.json(hit);
      return ++memoryReads === 1
        ? Response.json({ error: 'Profile memory unavailable' }, { status: 503 })
        : Response.json({ entries: [hit] });
    }
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) return Response.json(detail);
    return Response.json(catalog);
  });
  const state = await mount(transport, true);

  const paths = transport.mock.calls.map(([path]) => pathOf(path).pathname);
  expect(paths).toContain('/api/workspaces/ws-1/plugins/profile/management/memory');
  expect(paths).toContain('/api/workspaces/ws-1/plugins/profile/management/status');
  expect(paths.some((path) => path.startsWith('/api/plugins/'))).toBe(false);
  expect(paths.some((path) => path.endsWith('/management/scripts'))).toBe(false);
  expect(state().memoryError).toBe('Memory could not be loaded.');
  expect(state().memoryLoading).toBe(false);

  await act(async () => state().retryMemory());
  expect(memoryReads).toBe(2);
  expect(state().memoryError).toBeUndefined();
  expect(state().memories.map(({ id }) => id)).toEqual(['m1']);

  expect(await settle(() => state().remember('Likes green tea', 'm1'))).toBe(
    'This memory changed elsewhere. Reload and try again.',
  );
  expect(await settle(() => state().remember('Likes green tea', 'm1'))).toBeUndefined();
  expect(await settle(() => state().forget('m1'))).toBeUndefined();
  const writes = transport.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'DELETE');
  expect(writes.map(([path]) => pathOf(path).pathname)).toEqual(
    Array(3).fill('/api/workspaces/ws-1/plugins/profile/management/memory'),
  );
  expect(pathOf(writes[2][0]).search).toBe('?name=writer&id=m1&revision=2');
});

it('uses the workspace Scripts route and keeps the exact review until a conflict is refreshed', async () => {
  const pending = { name: 'greet', session: 's1', revision: 'a'.repeat(64) };
  const permanent = { name: pending.name, revision: 'b'.repeat(64) };
  const oldCode = { ...permanent, code: 'return 1;' };
  const pendingCode = { ...pending, code: 'return 2;' };
  let nextCode = pendingCode;
  let nextPermanent: typeof oldCode | undefined = oldCode;
  let nextPost = 409;
  let failList = true;
  let failDestination = false;
  const transport = vi.fn<ApiTransport>(async (path, init) => {
    const { pathname, searchParams } = pathOf(path);
    if (pathname.endsWith('/management/scripts')) {
      if (init?.method === 'POST') return Response.json({ ...pending, pendingRemoved: false }, { status: nextPost });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (searchParams.has('script')) {
        if (searchParams.has('session')) return Response.json(nextCode);
        if (failDestination) return Response.json({}, { status: 503 });
        return nextPermanent ? Response.json(nextPermanent) : Response.json({}, { status: 404 });
      }
      return failList
        ? Response.json({}, { status: 503 })
        : Response.json({ permanent: [permanent], pending: [pending] });
    }
    if (pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) return Response.json(detail);
    return Response.json(catalog);
  });
  const state = await mount(transport, true, true);
  const calls = () => transport.mock.calls.filter(([path]) => pathOf(path).pathname.endsWith('/management/scripts'));
  expect(state().scripts.error).toBe(true);
  expect(calls()).toHaveLength(1);
  failList = false;
  await act(async () => state().scripts.onRefresh?.());
  expect(state().scripts.scripts?.pending).toEqual([pending]);
  expect(calls().some(([path]) => pathOf(path).searchParams.has('script'))).toBe(false);

  await act(async () => state().scripts.onOpen?.(pending));
  const reviewed = state().scripts.review!;
  expect(reviewed).toEqual({ source: pendingCode, permanent: oldCode });
  await settle(() => Promise.resolve(state().scripts.onAction?.('promote', reviewed)));
  const [promotionPath, request] = calls().find(([, init]) => init?.method === 'POST')!;
  expect(pathOf(promotionPath).pathname).toBe('/api/workspaces/ws-1/plugins/profile/management/scripts');
  expect(typeof request?.body === 'string' && JSON.parse(request.body)).toEqual({
    script: pending.name,
    session: pending.session,
    pendingRevision: pending.revision,
    permanentRevision: permanent.revision,
  });
  expect(state().scripts).toMatchObject({ conflict: true, review: reviewed });
  await settle(() => Promise.resolve(state().scripts.onAction?.('promote', reviewed)));
  expect(calls().filter(([, init]) => init?.method === 'POST')).toHaveLength(1);

  await act(async () => state().scripts.onRefresh?.());
  expect(state().scripts.review).toBeUndefined();
  nextCode = { ...pendingCode, revision: 'c'.repeat(64), code: 'return 3;' };
  nextPermanent = undefined;
  failDestination = true;
  await act(async () => state().scripts.onOpen?.(pending));
  expect(state().scripts).toMatchObject({ sourceError: true, review: undefined });
  failDestination = false;
  await act(async () => state().scripts.onRetrySource?.());
  expect(state().scripts.review).toEqual({ source: nextCode });
  nextPost = 200;
  await settle(() => Promise.resolve(state().scripts.onAction?.('promote', state().scripts.review!)));
  const [, lastPost] = calls()
    .filter(([, init]) => init?.method === 'POST')
    .at(-1)!;
  expect(typeof lastPost?.body === 'string' && JSON.parse(lastPost.body)).toMatchObject({
    pendingRevision: nextCode.revision,
    permanentRevision: null,
  });
  expect(state().scripts).toMatchObject({ cleanupFailed: true, review: undefined });

  await act(async () => state().scripts.onOpen?.(pending));
  await settle(() => Promise.resolve(state().scripts.onAction?.('discard', state().scripts.review!)));
  nextPermanent = oldCode;
  await act(async () => state().scripts.onOpen?.(permanent));
  await settle(() => Promise.resolve(state().scripts.onAction?.('remove', state().scripts.review!)));
  const deletes = calls().filter(([, init]) => init?.method === 'DELETE');
  expect(deletes.map(([path]) => Object.fromEntries(pathOf(path).searchParams))).toEqual([
    { name: 'writer', script: pending.name, session: pending.session, revision: nextCode.revision },
    { name: 'writer', script: permanent.name, revision: permanent.revision },
  ]);
});
it('keeps host profile writes on the host mount and reports each refusal', async () => {
  const personal = {
    ...summary,
    origin: 'personal',
    editableSections: ['settings'],
    readOnlyReason: undefined,
  };
  let writes = 0;
  const transport = vi.fn<ApiTransport>(async (path: string, init?: RequestInit) => {
    const { pathname } = pathOf(path);
    if (init?.method && init.method !== 'GET')
      // Every write fails once, then succeeds.
      return ++writes % 2 === 1 ? Response.json({ error: 'Refused' }, { status: 422 }) : Response.json(personal);
    if (pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile'))
      return Response.json({ ...detail, ...personal, revisions: { settings: 'r1' } });
    return Response.json({
      ...catalog,
      profiles: [personal],
      default: { name: 'writer', from: 'personal', available: true },
      defaultRevision: 'd1',
    });
  });
  const state = await mount(transport, false);
  expect(state()).toMatchObject({ editable: true, canDelete: true, canToggleDefault: true, isDefault: true });

  await settle(() => state().toggleDefault());
  expect(state().messageError).toBe('Could not change the default profile. Reload and try again.');
  await settle(() => state().toggleDefault());
  const checkIns: CheckInValues = { enabled: false, interval: 'daily', prompt: '' };
  expect(await settle(() => state().saveCheckIns(checkIns))).toBe('Refused');
  expect(await settle(() => state().saveCheckIns(checkIns))).toBeUndefined();
  const values: NewProfileValues = { displayName: 'Ana', alias: 'ana', preset: 'default', routine: '' };
  expect(await settle(() => state().create(values))).toBe('Refused');
  expect(await settle(() => state().create(values))).toBeUndefined();
  expect(await settle(() => state().remove())).toBe('Refused');
  expect(await settle(() => state().remove())).toBeUndefined();
  expect(transport.mock.calls.every(([path]) => !pathOf(path).pathname.startsWith('/api/workspaces/'))).toBe(true);
});

it('reformats already loaded profile data when the selected language changes', async () => {
  registerLocaleCatalog('zh-CN', {
    'profile.time.today': '今天 {time}',
    'profile.time.justNow': '刚刚',
    'profile.sessions.one': '在 {count} 个打开的会话中',
  });
  const now = Date.now();
  const transport = vi.fn<ApiTransport>(async (path: string) => {
    const { pathname } = pathOf(path);
    if (pathname.endsWith('/management/memory'))
      return Response.json({
        entries: [{ id: 'm', title: 'Tea', excerpt: 'Likes tea', origin: 'manual', updatedAt: now }],
      });
    if (pathname.endsWith('/management/status'))
      return Response.json({ sessions: [{ sessionId: 's', nextCheckInAt: now }] });
    if (pathname.endsWith('/management/profile')) return Response.json(detail);
    return Response.json(catalog);
  });
  const state = await mount(transport, true);
  const reads = transport.mock.calls.length;
  expect(state().selected?.activeSummary).toBe('In 1 open chat');
  expect(state().memories[0]?.age).toBe('Just now');
  await act(async () => setLocale('zh-CN'));
  expect(state().selected?.activeSummary).toBe('在 1 个打开的会话中');
  expect(state().selected?.nextCheckIn).toMatch(/^今天 /);
  expect(state().memories[0]?.age).toBe('刚刚');
  await act(async () => setLocale('en'));
  expect(state().selected?.activeSummary).toBe('In 1 open chat');
  expect(transport.mock.calls).toHaveLength(reads);
});

it('handles missing profiles on a ready catalog, pending profiles on a partial catalog, and ready empty catalogs', async () => {
  const second = { ...summary, name: 'rhea', isDefault: false };
  let readiness: 'ready' | 'unavailable' = 'ready';
  let list = [summary, second];
  const transport = vi.fn<ApiTransport>(async (path: string) => {
    const { pathname } = pathOf(path);
    if (pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) return Response.json(detail);
    return Response.json({ ...catalog, profiles: list, readiness });
  });

  const readyMissing = await mount(transport, false, false, 'gone');
  expect(readyMissing().name).toBe('writer');
  expect(readyMissing().missing).toBe('gone');
  expect(readyMissing().pending).toBeUndefined();

  const organization = await mount(transport, false, false, 'gone', true);
  expect(organization().name).toBeUndefined();
  expect(organization().selected).toBeUndefined();
  expect(organization().pending).toBe('gone');
  await act(async () => organization().select('writer'));
  expect(organization().name).toBe('writer');

  readiness = 'unavailable';
  list = [summary];
  const partial = await mount(transport, false, false, 'rhea');
  expect(partial().name).toBeUndefined();
  expect(partial().pending).toBe('rhea');
  expect(partial().missing).toBeUndefined();

  readiness = 'ready';
  list = [summary, second];
  await settle(() => {
    partial().retryCatalog();
    return Promise.resolve();
  });
  expect(partial().name).toBe('rhea');
  expect(partial().pending).toBeUndefined();
  expect(partial().missing).toBeUndefined();

  list = [];
  const empty = await mount(transport, false, false, 'gone');
  expect(empty().name).toBeUndefined();
  expect(empty().missing).toBeUndefined();
  expect(empty().pending).toBeUndefined();
});

it('holds loading without false missing fallback while post-create catalog refresh is delayed', async () => {
  const personal = {
    ...summary,
    origin: 'personal',
    editableSections: ['identity', 'settings'],
    readOnlyReason: undefined,
  };
  const createdSummary = { ...personal, name: 'nova', identity: { name: 'Nova' }, isDefault: false };
  let resolveRefresh: ((response: Response) => void) | undefined;
  let catalogCalls = 0;
  const transport = vi.fn<ApiTransport>(async (path: string, init?: RequestInit) => {
    const { pathname } = pathOf(path);
    if (init?.method === 'POST') {
      return Response.json({ name: 'nova' }, { status: 201 });
    }
    if (pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) {
      const name = pathOf(path).searchParams.get('name');
      return Response.json({ ...detail, ...(name === 'nova' ? createdSummary : personal) });
    }
    catalogCalls += 1;
    if (catalogCalls === 1) {
      return Response.json({ ...catalog, profiles: [personal], readiness: 'ready' });
    }
    return new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
  });

  const state = await mount(transport, false);
  expect(state().name).toBe('writer');

  const createError = await settle(() =>
    state().create({ displayName: 'Nova', alias: 'nova', preset: 'focused', routine: '' }),
  );
  expect(createError).toBeUndefined();
  expect(state().missing).toBeUndefined();
  expect(state().name).toBeUndefined();
  expect(state().detailState).toBe('loading');

  await act(async () => {
    resolveRefresh?.(Response.json({ ...catalog, profiles: [personal, createdSummary], readiness: 'ready' }));
  });
  expect(state().name).toBe('nova');
  expect(state().missing).toBeUndefined();
});

it('derives canEditCheckIns from settings editability separately from general editable', async () => {
  const identityOnly = {
    ...summary,
    origin: 'personal',
    editableSections: ['identity'],
    readOnlyReason: undefined,
  };
  const transport = vi.fn<ApiTransport>(async (path: string) => {
    const { pathname } = pathOf(path);
    if (pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) return Response.json({ ...detail, ...identityOnly });
    return Response.json({ ...catalog, profiles: [identityOnly], readiness: 'ready' });
  });
  const state = await mount(transport, false);
  expect(state().editable).toBe(true);
  expect(state().canEditCheckIns).toBe(false);
});

it('closes Delete when profile A disappears, never deletes B, and stays closed if A returns', async () => {
  const profileA = {
    ...summary,
    name: 'alpha',
    identity: { name: 'Alpha' },
    origin: 'personal',
    editableSections: ['identity', 'persona', 'playbook', 'settings'],
    readOnlyReason: undefined,
  };
  const profileB = {
    ...profileA,
    name: 'beta',
    identity: { name: 'Beta' },
    isDefault: false,
  };
  let profilesList = [profileA, profileB];
  let readiness: 'ready' | 'unavailable' = 'unavailable';
  const deletedNames: string[] = [];
  const transport = vi.fn<ApiTransport>(async (path: string, init?: RequestInit) => {
    const url = pathOf(path);
    if (init?.method === 'DELETE' && url.pathname.endsWith('/management/profile')) {
      deletedNames.push(url.searchParams.get('name') ?? '');
      return new Response(null, { status: 204 });
    }
    if (init?.method === 'PATCH' && url.pathname.endsWith('/management/default')) {
      return Response.json({ default: null });
    }
    if (url.pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    if (url.pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (url.pathname.endsWith('/management/profile')) {
      const target = url.searchParams.get('name') === 'beta' ? profileB : profileA;
      return Response.json({ ...detail, ...target, revisions: { identity: 'r1' } });
    }
    return Response.json({
      profiles: profilesList,
      default: { name: 'beta', from: 'personal', available: true },
      defaultRevision: 'd1',
      readiness,
    });
  });

  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      createElement(ProfilePage, {
        dashboardApi: { request: transport, key: 'host' },
        pageItemId: 'alpha',
      } as unknown as Parameters<typeof ProfilePage>[0]),
    ),
  );

  // Open More profile actions -> Delete profile on Alpha
  const moreButton = container.querySelector('button[aria-label="More profile actions"]') as HTMLButtonElement | null;
  expect(moreButton).not.toBeNull();
  await act(async () => {
    moreButton!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
    moreButton!.click();
  });
  const deleteItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
    el.textContent?.includes('Delete profile'),
  ) as HTMLElement | undefined;
  expect(deleteItem).toBeDefined();
  await act(async () => {
    deleteItem!.click();
  });
  expect(document.body.textContent).toContain('Delete Alpha?');

  // Refresh catalog without Alpha -> dialog closes, Beta is selected, no delete sent for Beta
  profilesList = [profileB];
  readiness = 'ready';
  const retryButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent === 'Try again',
  );
  expect(retryButton).toBeDefined();
  await act(async () => {
    retryButton!.click();
  });
  expect(document.body.textContent).not.toContain('Delete Alpha?');
  expect(document.body.textContent).not.toContain('Delete Beta?');
  expect(container.querySelector('h1')?.textContent).toBe('Beta');
  expect(deletedNames).toEqual([]);

  // Restore Alpha via another catalog refresh (triggered by Clear default on Beta) -> Delete stays closed
  profilesList = [profileA, profileB];
  const betaMore = container.querySelector('button[aria-label="More profile actions"]') as HTMLButtonElement | null;
  expect(betaMore).not.toBeNull();
  await act(async () => {
    betaMore!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: false }));
    betaMore!.click();
  });
  const toggleDefaultItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
    el.textContent?.includes('Clear default'),
  ) as HTMLElement | undefined;
  expect(toggleDefaultItem).toBeDefined();
  await act(async () => {
    toggleDefaultItem!.click();
  });
  expect(container.querySelector('h1')?.textContent).toBe('Alpha');
  expect(document.body.textContent).not.toContain('Delete Alpha?');
  expect(deletedNames).toEqual([]);
});

it('shows non-creatable empty state copy in workspace scope when no profiles exist', async () => {
  const transport = vi.fn<ApiTransport>(async () => Response.json({ profiles: [], default: null, readiness: 'ready' }));
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      createElement(ProfilePage, {
        dashboardApi: { request: transport, key: 'ws', workspaceId: 'ws-1' },
      } as unknown as Parameters<typeof ProfilePage>[0]),
    ),
  );
  expect(container.textContent).toContain('Profiles created on this host appear here.');
  expect(container.textContent).not.toContain('New profile');
});

it('keeps assistant actions usable after a host chart failure and targets the displayed profile', async () => {
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  const caught = vi.fn();
  const root = createRoot(container, { onCaughtError: caught });
  roots.push(root);
  const select = vi.fn();
  await act(async () =>
    root.render(
      createElement(ProfileOrganization, {
        displayName: 'Writer',
        workspaceScoped: false,
        state: 'ready',
        onRetry: vi.fn(),
        onCreateAssistant: vi.fn(),
        onOpenOrgChart: select,
        renderOrganizationChart: () => {
          throw new Error('Chart unavailable');
        },
        data: {
          revision: 1,
          profile: { name: 'writer', origin: 'personal', sourceId: 'files' },
          scope: 'host',
          coverage: 'complete',
          unattributedBots: 0,
          workspaces: [
            {
              workspaceId: 'home',
              available: true,
              bots: [
                {
                  sessionId: 'notes',
                  name: 'Notes',
                  state: 'dormant',
                  coordinator: false,
                  reporting: { status: 'none' },
                  coordinates: [],
                },
              ],
            },
          ],
        },
      }),
    ),
  );
  expect(caught).toHaveBeenCalled();
  expect(container.textContent).toContain('Create assistant');
  const decision = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Decision controls',
  );
  decision?.click();
  expect(select).toHaveBeenCalledWith({ profileItem: 'writer', workspace: 'home', session: 'notes' });
});

it('opens a playbook reference as Markdown and saves an edit at the revision it read', async () => {
  let text = '---\ndomains: [social]\n---\n# House rules';
  const writes: unknown[] = [];
  const transport: ApiTransport = async (path, init) => {
    const url = pathOf(path);
    if (url.pathname.endsWith('/management/playbook')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body as string) as { text: string; revision: string };
        writes.push({ reference: url.searchParams.get('reference'), ...body });
        text = body.text;
        return Response.json({ revision: 'b'.repeat(64) });
      }
      return Response.json({ reference: 'roles/social', text, revision: 'a'.repeat(64) });
    }
    if (url.pathname.endsWith('/management/profile'))
      return Response.json({
        ...detail,
        persona: [{ file: 'AGENTS.md', text: '@playbook:roles/social', truncated: false }],
      });
    if (url.pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (url.pathname.endsWith('/management/memory')) return Response.json({ entries: [] });
    return Response.json(catalog);
  };
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      createElement(ProfilePage, {
        dashboardApi: { request: transport, key: 'ws', workspaceId: 'ws-1' },
      } as unknown as Parameters<typeof ProfilePage>[0]),
    ),
  );
  const press = async (label: string) => {
    const button = Array.from(document.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === label || item.textContent === label,
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };

  await press('Open playbook roles/social');
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('House rules');
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('domains:');

  await press('Edit');
  const field = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  expect(field.value).toBe(text);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '# New rules');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press('Save changes');
  expect(writes).toEqual([{ reference: 'roles/social', text: '# New rules', revision: 'a'.repeat(64) }]);
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('New rules');
});

it('opens the first assistant workspace from All profiles and keeps personal profiles one step away', async () => {
  const transport = vi.fn<ApiTransport>(async (path: string) => {
    const { pathname } = pathOf(path);
    if (pathname.endsWith('/management/status')) return Response.json({ sessions: [] });
    if (pathname.endsWith('/management/profile')) return Response.json(detail);
    return Response.json(catalog);
  });
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const openPage = vi.fn();
  const open = vi.fn();
  const openPersonalProfiles = vi.fn();
  const press = (label: string) =>
    act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === label)!
        .click(),
    );
  const tile = (homeProfiles: unknown[]) =>
    act(async () =>
      root.render(
        createElement(ProfileDashboardTile, {
          dashboardApi: { request: transport, key: 'host' },
          openPage,
          homeProfiles,
        } as unknown as Parameters<typeof ProfileDashboardTile>[0]),
      ),
    );
  await tile([{ workspaceId: 'ws-1', name: 'writer', displayName: 'Writer', source: 'Executive', open }]);
  await press('All profiles');
  expect(open).toHaveBeenCalledOnce();
  expect(openPage).not.toHaveBeenCalled();
  await tile([]);
  await press('All profiles');
  expect(openPage).toHaveBeenCalledExactlyOnceWith('profiles');

  await act(async () =>
    root.render(
      createElement(ProfilePage, {
        dashboardApi: { request: transport, key: 'ws', workspaceId: 'ws-1' },
        openPersonalProfiles,
      } as unknown as Parameters<typeof ProfilePage>[0]),
    ),
  );
  await press('Personal profiles');
  expect(openPersonalProfiles).toHaveBeenCalledOnce();
});
