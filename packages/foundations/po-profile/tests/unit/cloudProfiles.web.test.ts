// @vitest-environment jsdom
import { createApiClient, sessionApiAddress, setLocale, type ApiTransport } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CloudProfiles } from '../../src/extensions/(frontend)/_components/CloudProfiles';
import { ProfilePage } from '../../src/extensions/(frontend)/_components/ProfileSurfaces';
import { routes } from '../../src/types/apiRoutes';

const profiles = [
  {
    name: 'rhea',
    identity: { name: 'Rhea', role: 'Architect' },
    origin: 'personal',
    sourceId: 'files',
    kind: 'explicit',
    isDefault: false,
    editableSections: ['identity', 'playbook'],
  },
];
const catalog = {
  profiles,
  default: null,
  defaultRevision: 'v1',
  readiness: 'ready',
  capabilities: { memory: false, scripts: false, orgEditable: false },
};
const roots: { unmount(): void }[] = [];
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  setLocale('en');
});
async function mount(transport: ApiTransport, entry = false, orgEditable = false) {
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const api = createApiClient(routes, {
    scopes: ['host'],
    basePath: 'profile',
    sessionAddress: sessionApiAddress,
    transport,
  }).host;
  await act(async () =>
    root.render(
      entry
        ? createElement(ProfilePage, { dashboardApi: { request: transport, key: 'cloud' } } as Parameters<
            typeof ProfilePage
          >[0])
        : createElement(CloudProfiles, { api, orgEditable }),
    ),
  );
  return container;
}
async function click(text: string) {
  const button = Array.from(document.querySelectorAll('button')).find((button) => button.textContent === text);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
it('reads host capabilities before mounting Cloud profiles, grouping identical names without any memory or status request', async () => {
  const requests: string[] = [];
  const container = await mount(async (path) => {
    requests.push(path);
    return Response.json(catalog);
  }, true);
  expect(container.textContent).toContain('Your private profiles');
  expect(container.textContent).toContain('Org profiles');
  expect(container.querySelectorAll('h3')).toHaveLength(2);
  expect(container.querySelector('h1')?.textContent).toBe('Profiles');
  expect(container.textContent).not.toContain('Memory');
  expect(
    requests.every(
      (path) =>
        path.includes('/management') &&
        !path.includes('/memory') &&
        !path.includes('/status') &&
        !path.includes('/scripts'),
    ),
  ).toBe(true);
  expect(requests.some((path) => path.includes('scope=member'))).toBe(true);
  expect(requests.some((path) => path.includes('scope=org'))).toBe(true);
});
it('replaces a failed initial load with an error and functional Retry instead of an endless spinner', async () => {
  let failed = true;
  const container = await mount(
    async () => (failed ? Response.json({ error: 'Offline' }, { status: 503 }) : Response.json(catalog)),
    true,
  );
  expect(container.textContent).not.toContain('Loading profiles');
  expect(container.textContent).toContain('Could not load profiles.');
  failed = false;
  await click('Try again');
  expect(container.textContent).toContain('Your private profiles');
});
it('creates only in the selected scope, assigns a fresh id, and never sends private-session or memory requests', async () => {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  await mount(async (path, options) => {
    if (options?.method === 'POST') {
      if (typeof options.body !== 'string') throw new Error('Expected JSON body');
      writes.push({ path, body: JSON.parse(options.body) });
      return Response.json({ name: 'created' });
    }
    return Response.json(catalog);
  });
  await click('Create profile');
  expect(document.querySelectorAll('input[type=radio]')).toHaveLength(1);
  const input = document.querySelector('input[required]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Rhea');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  expect(writes).toHaveLength(1);
  expect(writes[0]!.path).toContain('scope=member');
  expect(writes[0]!.body).toMatchObject({ createOnly: true, displayName: 'Rhea' });
  expect(writes[0]!.body.alias).toMatch(/^profile-[a-f0-9]{8}$/);
});
it('offers Retry for a failed scoped catalog and then recovers without mounting unsupported hooks', async () => {
  let failed = true;
  const container = await mount(async () =>
    failed ? Response.json({ error: 'Denied' }, { status: 403 }) : Response.json(catalog),
  );
  expect(container.textContent).toContain("Couldn't load profiles");
  failed = false;
  await click('Try again');
  expect(container.textContent).toContain('Your private profiles');
});

async function fill(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  expect(input).not.toBeNull();
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit() {
  await act(async () =>
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
}
async function menu(scope: 'Private' | 'Org', action?: string) {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="Profile actions: Rhea · ${scope}"]`)!;
  expect(trigger).not.toBeNull();
  await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  if (action) {
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role=menuitem]')).find(
      (element) => element.textContent === action,
    );
    expect(item).toBeDefined();
    await act(async () => item!.click());
  }
}
const detail = {
  ...profiles[0],
  envKeys: [],
  persona: [{ file: 'AGENTS.md', text: 'Original instructions', truncated: false }],
  revisions: { identity: 'identity-v1', playbook: 'playbook-v1' },
};
function readResponse(path: string) {
  if (path.includes('/credentials')) return Response.json({ revision: 1, references: [], entries: [] });
  return Response.json(path.includes('/management/profile?') ? detail : catalog);
}

it('lets admins select org scope, keeps instructions, and cancels without a write', async () => {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  await mount(
    async (path, options) => {
      if (options?.method === 'POST') {
        if (typeof options.body !== 'string') throw new Error('Expected JSON body');
        writes.push({ path, body: JSON.parse(options.body) });
        return Response.json({ name: 'created' });
      }
      return readResponse(path);
    },
    false,
    true,
  );
  await click('Create profile');
  expect(document.querySelectorAll('input[type=radio]')).toHaveLength(2);
  await click('Cancel');
  expect(writes).toHaveLength(0);
  await click('Create profile');
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type=radio]')[1]!.click());
  await fill('input[required]', '  Org architect  ');
  await fill('textarea', 'Keep instructions');
  await submit();
  expect(writes[0]!.path).toContain('scope=org');
  expect(writes[0]!.body).toMatchObject({ displayName: 'Org architect', playbook: 'Keep instructions' });
  expect(document.querySelector('form')).toBeNull();
});

it.each([409, 403, 'network'] as const)('keeps the create draft on %s and retries the save', async (failure) => {
  let fail = true;
  await mount(async (path, options) => {
    if (options?.method === 'POST') {
      if (fail) {
        if (failure === 'network') throw new Error('Offline');
        return Response.json({ error: 'private server details' }, { status: failure });
      }
      return Response.json({ name: 'created' });
    }
    return readResponse(path);
  });
  await click('Create profile');
  await fill('input[required]', 'Draft');
  await submit();
  expect(document.querySelector('input[required]')).toHaveProperty('value', 'Draft');
  expect(document.querySelector('[role=alert]')!.textContent).toContain(
    failure === 409 ? 'changed elsewhere' : 'Could not save changes',
  );
  expect(document.body.textContent).not.toContain('private server details');
  fail = false;
  await click('Try again');
  await submit();
  expect(document.querySelector('form')).toBeNull();
});

it('loads an editor, preserves section revisions and sends only the selected scoped edit', async () => {
  const writes: { path: string; body: unknown }[] = [];
  await mount(async (path, options) => {
    if (options?.method === 'PUT') {
      if (typeof options.body !== 'string') throw new Error('Expected JSON body');
      writes.push({ path, body: JSON.parse(options.body) });
      return Response.json({ revisions: { identity: 'v2', playbook: 'v2' } });
    }
    return readResponse(path);
  });
  await menu('Private', 'Edit profile');
  expect(document.querySelector('textarea')).toHaveProperty('value', 'Original instructions');
  await fill('input[required]', '  Renamed  ');
  await fill('textarea', 'New instructions');
  await submit();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.path).toContain('scope=member');
  expect(writes[0]!.path).toContain('name=rhea');
  expect(writes[0]!.body).toEqual({
    edits: [
      { section: 'identity', revision: 'identity-v1', values: { name: 'Renamed' } },
      { section: 'playbook', revision: 'playbook-v1', values: { text: 'New instructions' } },
    ],
  });
});

it.each([503, 'network'] as const)('recovers a failed detail read (%s) using Retry', async (failure) => {
  let fail = true;
  await mount(async (path) => {
    if (path.includes('/management/profile?') && fail) {
      if (failure === 'network') throw new Error('Offline');
      return Response.json({ error: 'Unavailable' }, { status: failure });
    }
    return readResponse(path);
  });
  await menu('Private', 'Edit profile');
  expect(document.querySelector('[role=alert]')).not.toBeNull();
  expect(document.querySelector('button[type=submit]')).toHaveProperty('disabled', true);
  fail = false;
  await click('Try again');
  expect(document.querySelector('input[required]')).toHaveProperty('value', 'Rhea');
  await click('Cancel');
  expect(document.querySelector('form')).toBeNull();
});

it('confirms delete, preserves the refusal, and only deletes after a successful retry', async () => {
  const deletes: string[] = [];
  let refuse = true;
  await mount(async (path, options) => {
    if (options?.method === 'DELETE') {
      deletes.push(path);
      return refuse ? Response.json({ error: 'In use' }, { status: 409 }) : new Response(null, { status: 204 });
    }
    return readResponse(path);
  });
  await menu('Private', 'Delete profile');
  expect(document.body.textContent).toContain('Delete profile: Rhea?');
  expect(deletes).toHaveLength(0);
  await click('Cancel');
  await menu('Private', 'Delete profile');
  await click('Delete profile');
  expect(document.body.textContent).toContain('changed elsewhere or is in use or set as default');
  refuse = false;
  await click('Delete profile');
  expect(deletes).toHaveLength(2);
  expect(deletes.every((path) => path.includes('scope=member') && path.includes('name=rhea'))).toBe(true);
  expect(document.body.textContent).not.toContain('Delete profile: Rhea?');
});

it.each([
  ['Private', false, false, 'member', 'rhea'],
  ['Org', false, false, 'member', 'org:rhea'],
  ['Org', true, false, 'org', 'rhea'],
  ['Org', true, true, 'org', null],
  ['Private', false, true, 'member', null],
] as const)(
  'sets or clears defaults for %s admin=%s existing=%s owner=%s',
  async (scope, admin, existing, owner, profile) => {
    const writes: { path: string; body: unknown }[] = [];
    await mount(
      async (path, options) => {
        if (options?.method === 'PUT') {
          if (typeof options.body !== 'string') throw new Error('Expected JSON body');
          writes.push({ path, body: JSON.parse(options.body) });
          return Response.json({ revision: 'v2' });
        }
        const currentScope = new URL(path, 'https://test.invalid').searchParams.get('scope');
        return Response.json({
          ...catalog,
          default: existing ? { name: 'rhea', scope: currentScope, from: 'personal', available: true } : null,
        });
      },
      false,
      admin,
    );
    await menu(scope, 'Set default');
    const rows = Array.from(document.querySelectorAll('label')).filter(
      (label) => label.textContent === (owner === 'org' ? 'Org default' : 'Your default'),
    );
    const button = rows[0]!.parentElement!.querySelector('button')!;
    await act(async () => button.click());
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toContain(`scope=${owner}`);
    expect(writes[0]!.body).toEqual({ revision: 'v1', profile });
  },
);

it('renders empty catalogs and hides org writes for read-only profiles while keeping personal defaults', async () => {
  const container = await mount(async (path) =>
    Response.json({
      ...catalog,
      profiles: path.includes('scope=member')
        ? []
        : [{ ...profiles[0], editableSections: [], identity: { name: 'Rhea' } }],
    }),
  );
  expect(container.textContent).toContain('No profiles yet');
  expect(container.textContent).toContain('Shared systems architect');
  await menu('Org');
  expect(Array.from(document.querySelectorAll('[role=menuitem]')).map((item) => item.textContent)).toEqual([
    'Set default',
  ]);
  const item = document.querySelector<HTMLElement>('[role=menuitem]')!;
  await act(async () => item.click());
  expect(container.textContent).toContain('Your default');
  expect(container.textContent).not.toContain('Org default');
  await click('Close');
});

it.each([
  ['vi', 'Hồ sơ', 'Tạo hồ sơ'],
  ['zh', '配置档案', '创建档案'],
] as const)('renders Cloud copy in %s and preserves the draft when language changes', async (locale, title, create) => {
  setLocale(locale);
  const container = await mount(async () => Response.json(catalog));
  expect(container.querySelector('h1')!.textContent).toBe(title);
  await click(create);
  await fill('input[required]', 'Unsubmitted draft');
  await act(async () => setLocale('en'));
  expect(container.querySelector('h2')!.textContent).toBe('Create profile');
  expect(container.querySelector('input[required]')).toHaveProperty('value', 'Unsubmitted draft');
});

it('uses stable ids and blank instructions when optional display identity and playbook are absent', async () => {
  await mount(async (path) => {
    if (path.includes('/credentials')) return readResponse(path);
    const bare = { ...profiles[0], identity: undefined };
    if (path.includes('/management/profile?')) return Response.json({ ...detail, ...bare, persona: [] });
    return Response.json({ ...catalog, profiles: [bare] });
  });
  expect(document.querySelector('h3')!.textContent).toBe('rhea');
  expect(document.body.textContent).toContain('Your systems architect');
  const trigger = document.querySelector('button[aria-label="Profile actions: rhea · Private"]')!;
  await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const edit = Array.from(document.querySelectorAll<HTMLElement>('[role=menuitem]')).find(
    (item) => item.textContent === 'Edit profile',
  )!;
  await act(async () => edit.click());
  expect(document.querySelector('input[required]')).toHaveProperty('value', 'rhea');
  expect(document.querySelector('textarea')).toHaveProperty('value', '');
});

it('shows legacy unqualified defaults and prevents default writes without a revision', async () => {
  await mount(async () =>
    Response.json({
      ...catalog,
      default: { name: 'rhea', from: 'personal', available: true },
      defaultRevision: undefined,
    }),
  );
  expect(document.body.textContent).toContain('Your default');
  expect(document.body.textContent).toContain('Org default');
  await menu('Private', 'Set default');
  expect(
    Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Clear default'),
  ).toHaveProperty('disabled', true);
  await click('Close');
});

it('keeps a pending create single-flight and prevents cancellation until it settles', async () => {
  let finish: ((response: Response) => void) | undefined;
  const writes = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await mount(async (path, options) => (options?.method === 'POST' ? writes() : readResponse(path)));
  await click('Create profile');
  await fill('input[required]', 'Pending');
  await submit();
  await submit();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(
    Array.from(document.querySelectorAll('button')).find((button) => button.textContent === 'Cancel'),
  ).toHaveProperty('disabled', true);
  await act(async () => finish!(Response.json({ name: 'created' })));
  expect(document.querySelector('form')).toBeNull();
});

it('treats unavailable readiness as a failed catalog rather than an empty list', async () => {
  const container = await mount(async () => Response.json({ ...catalog, profiles: [], readiness: 'unavailable' }));
  expect(container.textContent).toContain("Couldn't load profiles");
  expect(container.textContent).not.toContain('No profiles yet');
});

it('mounts the Cloud page using capabilities, with recovery and no unsupported feature requests', async () => {
  const requests: string[] = [];
  let failed = true;
  const container = await mount(async (path) => {
    requests.push(path);
    return failed ? Response.json({ error: 'Offline' }, { status: 503 }) : Response.json(catalog);
  }, true);
  expect(container.textContent).toContain('Could not load profiles.');
  failed = false;
  await click('Try again');
  expect(container.textContent).toContain('Your private profiles');
  expect(container.textContent).not.toContain('Memory');
  expect(
    requests.every(
      (path) =>
        path.includes('/management') &&
        !path.includes('/memory') &&
        !path.includes('/status') &&
        !path.includes('/scripts'),
    ),
  ).toBe(true);
});

it.each([false, true])(
  'aborts both in-flight catalogs on unmount and ignores late completion (reject=%s)',
  async (reject) => {
    const pending: {
      signal: AbortSignal | null | undefined;
      resolve(value: Response): void;
      reject(error: Error): void;
    }[] = [];
    const container = await mount(
      async (_path, options) =>
        new Promise<Response>((resolve, fail) => {
          pending.push({ signal: options?.signal, resolve, reject: fail });
        }),
    );
    expect(container.textContent).toContain('Loading profiles');
    expect(pending).toHaveLength(2);
    await act(async () => roots.pop()!.unmount());
    expect(pending.every(({ signal }) => signal?.aborted)).toBe(true);
    await act(async () => {
      for (const read of pending) {
        if (reject) read.reject(new Error('Late offline response'));
        else read.resolve(Response.json(catalog));
      }
    });
    expect(container.childElementCount).toBe(0);
  },
);

it.each([false, true])(
  'cancels an in-flight detail read without replacing the list with stale data or errors (reject=%s)',
  async (reject) => {
    let resolveRead: ((value: Response) => void) | undefined;
    let rejectRead: ((error: Error) => void) | undefined;
    let signal: AbortSignal | null | undefined;
    const container = await mount(async (path, options) => {
      if (!path.includes('/management/profile?')) return readResponse(path);
      signal = options?.signal;
      return new Promise<Response>((resolve, fail) => {
        resolveRead = resolve;
        rejectRead = fail;
      });
    });
    await menu('Private', 'Edit profile');
    expect(container.querySelector('input[required]')).toBeNull();
    expect(container.querySelector('button[type=submit]')).toHaveProperty('disabled', true);
    await click('Cancel');
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      if (reject) rejectRead!(new Error('Late offline detail'));
      else resolveRead!(Response.json({ ...detail, identity: { name: 'Stale response' } }));
    });
    expect(container.textContent).toContain('Your private profiles');
    expect(container.textContent).not.toContain('Stale response');
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
  },
);
