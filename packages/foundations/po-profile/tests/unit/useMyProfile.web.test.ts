// @vitest-environment jsdom
import { createApiClient, sessionApiAddress, t, type ApiTransport } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MyProfileSettings } from '../../src/extensions/(frontend)/_components/MyProfileSettings';
import type { MyProfileProps } from '../../src/extensions/(frontend)/_components/myProfileTypes';
import type { MyProfileApi } from '../../src/extensions/(frontend)/_lib/myProfileApi';
import { useMyProfile } from '../../src/extensions/(frontend)/_lib/useMyProfile';
import { routes } from '../../src/types/apiRoutes';

function jsonBody(body: RequestInit['body']): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'string') throw new Error('Expected a JSON string body');
  return JSON.parse(body) as Record<string, unknown>;
}

const person = {
  id: 'u-123456789abc',
  revision: 3,
  name: 'Maya',
  role: 'Designer',
  objective: 'Focus',
  aboutMe: 'Clear options',
};
const avatar = 'data:image/png;base64,iVBORw0KGgo=';
interface TestRoot {
  render(node: ReactNode): void;
  unmount(): void;
}
const roots: TestRoot[] = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  await act(async () => {
    roots.splice(0).forEach((root) => root.unmount());
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
function api(transport: ApiTransport) {
  return createApiClient(routes, {
    scopes: ['host'],
    basePath: 'profile',
    sessionAddress: sessionApiAddress,
    transport,
  }).host;
}
async function mount(client: MyProfileApi, picker?: () => Promise<string | null>) {
  // react-dom is an existing package dependency. Keep the tiny renderer port typed without adding @types/react-dom.
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => TestRoot }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let value: MyProfileProps | undefined;
  function Probe({ client }: { client: MyProfileApi }) {
    value = useMyProfile(client, t, picker);
    return null;
  }
  const render = async (next: MyProfileApi) => {
    await act(async () => root.render(createElement(Probe, { client: next })));
  };
  await render(client);
  return {
    render,
    get value() {
      if (!value) throw new Error('Profile was not rendered');
      return value;
    },
  };
}

it('connects the actual settings form to the sealed host transport with accessible field labels', async () => {
  const transport = vi.fn(async (_path: string, init?: RequestInit) =>
    Response.json(init?.method === 'PUT' ? { ...person, role: 'Researcher', revision: 4 } : person),
  );
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => TestRoot }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () =>
    root.render(createElement(MyProfileSettings, { request: transport, requestWithStepUp: transport })),
  );
  const field = node.querySelector<HTMLInputElement>('#my-profile-occupation');
  if (!field) throw new Error('Occupation input missing');
  expect(node.querySelector('label[for="my-profile-occupation"]')?.textContent).toBe('Job or occupation');
  expect(node.querySelector(`#${field.getAttribute('aria-describedby')}`)?.textContent).toContain(
    'not your team access role',
  );
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, 'Researcher');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = node.querySelector('form');
  if (!form) throw new Error('Settings form missing');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(jsonBody(transport.mock.calls[1][1]?.body)).toMatchObject({
    role: 'Researcher',
    expectedRevision: person.revision,
    expectedProfileId: person.id,
  });
  expect(node.textContent).toContain('Your profile was saved on this host.');
});

it('loads through the host transport, validates, and locks duplicate saves', async () => {
  let resolveWrite: ((response: Response) => void) | undefined;
  const transport = vi.fn(async (_path: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Promise<Response>((resolve) => {
          resolveWrite = resolve;
        })
      : Response.json(person),
  );
  const hook = await mount(api(transport));
  expect(hook.value.draft).toEqual({
    name: 'Maya',
    occupation: 'Designer',
    objective: 'Focus',
    aboutMe: 'Clear options',
  });
  expect(hook.value.avatarUnavailable).toBe(true);
  expect(hook.value.onChooseImage).toBeUndefined();
  await act(async () => hook.value.onChange('name', ''));
  await act(async () => hook.value.onSave());
  expect(hook.value.invalid).toBe(true);
  expect(transport).toHaveBeenCalledTimes(1);
  await act(async () => hook.value.onChange('name', 'Maya Chen'));
  await act(async () => {
    hook.value.onSave();
    hook.value.onSave();
  });
  expect(hook.value.status).toBe('saving');
  expect(transport).toHaveBeenCalledTimes(2);
  await act(async () => resolveWrite?.(Response.json({ ...person, name: 'Maya Chen', revision: 4 })));
  expect(hook.value.status).toBe('saved');
  expect(hook.value.notice).toContain('saved on this host');
});

it('retains the chosen image and advanced text revision after a partial save, then retries just the image', async () => {
  let imageWrites = 0;
  const transport = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'GET') return Response.json(person);
    if (path.endsWith('/avatar'))
      return ++imageWrites === 1
        ? Response.json({ error: 'Rejected' }, { status: 422 })
        : Response.json({ ...person, role: 'Researcher', avatar, revision: 5 });
    return Response.json({ ...person, role: 'Researcher', revision: 4 });
  });
  const hook = await mount(api(transport), async () => avatar);
  await act(async () => hook.value.onChange('occupation', 'Researcher'));
  await act(async () => hook.value.onChooseImage?.());
  await act(async () => hook.value.onSave());
  expect(hook.value.status).toBe('failed');
  expect(hook.value.message).toContain('Your text was saved.');
  expect(hook.value.avatar).toBe(avatar);
  await act(async () => hook.value.onSave());
  expect(hook.value.status).toBe('saved');
  expect(transport.mock.calls.map(([path]) => path)).toEqual([
    '/api/plugins/profile/me',
    '/api/plugins/profile/me',
    '/api/plugins/profile/me/avatar',
    '/api/plugins/profile/me/avatar',
  ]);
  expect(jsonBody(transport.mock.calls[3][1]?.body)).toEqual({
    avatar,
    expectedRevision: 4,
    expectedProfileId: person.id,
  });
});

it('keeps drafts locked on conflict until latest values are reviewed and explicitly rebased', async () => {
  let reads = 0;
  let writes = 0;
  const transport = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'GET')
      return Response.json(++reads === 1 ? person : { ...person, name: 'Latest name', revision: 8 });
    return ++writes === 1
      ? Response.json({ error: 'Changed' }, { status: 409 })
      : Response.json({ ...person, name: 'My draft', revision: 9 });
  });
  const hook = await mount(api(transport));
  await act(async () => hook.value.onChange('name', 'My draft'));
  await act(async () => hook.value.onSave());
  expect(hook.value.status).toBe('conflict');
  await act(async () => hook.value.onSave());
  expect(writes).toBe(1);
  await act(async () => hook.value.onReviewLatest());
  expect(hook.value.latest?.name).toBe('Latest name');
  expect(hook.value.draft.name).toBe('My draft');
  expect(hook.value.status).toBe('conflict');
  await act(async () => hook.value.onKeepDraft());
  await act(async () => hook.value.onSave());
  expect(jsonBody(transport.mock.calls.at(-1)?.[1]?.body).expectedRevision).toBe(8);
});

it('does not rebase one signed-in person’s draft onto a different profile', async () => {
  let reads = 0;
  const transport = vi.fn(async (_path: string, init?: RequestInit) =>
    init?.method === 'GET'
      ? Response.json(++reads === 1 ? person : { ...person, id: 'u-abcdef123456', name: 'Another person' })
      : Response.json({ error: 'Changed' }, { status: 409 }),
  );
  const hook = await mount(api(transport));
  await act(async () => hook.value.onChange('name', 'Private draft'));
  await act(async () => hook.value.onSave());
  await act(async () => hook.value.onReviewLatest());
  expect(hook.value.message).toContain('signed-in profile changed');
  expect(hook.value.canKeepDraft).toBe(false);
  await act(async () => hook.value.onKeepDraft());
  expect(hook.value.status).toBe('conflict');
  expect(hook.value.draft.name).toBe('Private draft');
  await act(async () => hook.value.onUseLatest());
  expect(hook.value.draft.name).toBe('Another person');
  expect(hook.value.latest).toBeUndefined();
});

it('discards stale reads after a host/transport change', async () => {
  let resolveOld: ((response: Response) => void) | undefined;
  const oldApi = api(
    async () =>
      new Promise<Response>((resolve) => {
        resolveOld = resolve;
      }),
  );
  const hook = await mount(oldApi);
  expect(hook.value.status).toBe('loading');
  await hook.render(api(async () => Response.json({ ...person, name: 'New host', id: 'u-otherhost' })));
  expect(hook.value.draft.name).toBe('New host');
  await act(async () => resolveOld?.(Response.json(person)));
  expect(hook.value.draft.name).toBe('New host');
});

it('discards stale save completions after a host change', async () => {
  let resolveOld: ((response: Response) => void) | undefined;
  const oldApi = api(async (_path, init) =>
    init?.method === 'PUT'
      ? new Promise<Response>((resolve) => {
          resolveOld = resolve;
        })
      : Response.json(person),
  );
  const hook = await mount(oldApi);
  await act(async () => hook.value.onChange('name', 'Old host draft'));
  await act(async () => hook.value.onSave());
  await hook.render(api(async () => Response.json({ ...person, name: 'New host', id: 'u-otherhost' })));
  await act(async () => resolveOld?.(Response.json({ ...person, name: 'Old host draft', revision: 4 })));
  expect(hook.value.draft.name).toBe('New host');
  expect(hook.value.status).toBe('idle');
});

it('retries unavailable profiles and treats picker cancellation as no change', async () => {
  let reads = 0;
  const hook = await mount(
    api(async () => (++reads === 1 ? Response.json({ error: 'Offline' }, { status: 503 }) : Response.json(person))),
    async () => null,
  );
  expect(hook.value.status).toBe('unavailable');
  await act(async () => hook.value.onRetry());
  expect(hook.value.status).toBe('idle');
  await act(async () => hook.value.onChooseImage?.());
  expect(hook.value.avatar).toBeNull();
  expect(hook.value.status).toBe('idle');
});

it('retains existing avatar when device image selection fails', async () => {
  const hook = await mount(
    api(async () => Response.json({ ...person, avatar })),
    async () => {
      throw new Error('Photo access denied');
    },
  );
  await act(async () => hook.value.onChooseImage?.());
  expect(hook.value.avatar).toBe(avatar);
  expect(hook.value.message).toBe('Photo access denied');
  expect(hook.value.status).toBe('failed');
});

it('connects account-backed settings to hash-checked writes without host memory copy', async () => {
  const account = { ...person, source: 'account', hash: 'initial-hash', personMissing: false };
  const transport = vi.fn(async (_path: string, init?: RequestInit) =>
    Response.json(init?.method === 'PUT' ? { ...account, role: 'Researcher', hash: 'saved-hash' } : account),
  );
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => TestRoot }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  await act(async () =>
    root.render(createElement(MyProfileSettings, { request: transport, requestWithStepUp: transport })),
  );
  expect(node.textContent).toContain('Stored in your account for this org.');
  expect(node.textContent).not.toContain('Shared conversation, shared memory');
  const field = node.querySelector<HTMLInputElement>('#person-role');
  if (!field) throw new Error('Account role field missing');
  const save = Array.from(node.querySelectorAll('button')).find((button) => button.textContent === 'Save');
  expect(save?.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, 'Researcher');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(save?.disabled).toBe(false);
  await act(async () => save?.click());
  expect(jsonBody(transport.mock.calls[1][1]?.body)).toMatchObject({
    expectedHash: 'initial-hash',
    role: 'Researcher',
  });
  expect(node.textContent).toContain('Saved. Changes reach new sessions.');
});

it('renders account states and keeps conflict recovery and avatar actions reachable', async () => {
  const { AccountMyProfile } = await import('../../src/extensions/(frontend)/_components/MyProfile');
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => TestRoot }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const callbacks = {
    onChange: vi.fn(),
    onSave: vi.fn(),
    onRetry: vi.fn(),
    onReviewLatest: vi.fn(),
    onKeepDraft: vi.fn(),
    onUseLatest: vi.fn(),
    onChooseImage: vi.fn(),
    onRemoveImage: vi.fn(),
  };
  const base: MyProfileProps = {
    draft: { name: 'Maya', occupation: 'Designer', objective: 'Focus', aboutMe: 'Clear options' },
    status: 'idle',
    dirty: true,
    ...callbacks,
  };
  const render = async (changes: Partial<MyProfileProps>) => {
    await act(async () => root.render(createElement(AccountMyProfile, { ...base, ...changes })));
  };
  const click = async (label: string) => {
    const button = Array.from(node.querySelectorAll('button')).find((entry) => entry.textContent === label);
    if (!button) throw new Error(`Button missing: ${label}`);
    await act(async () => button.click());
  };
  await render({ status: 'loading' });
  expect(node.textContent).toContain('Loading your profile');
  expect(node.querySelectorAll('h2')).toHaveLength(1);
  await render({ status: 'loading', embedded: true });
  expect(node.querySelectorAll('h1, h2')).toHaveLength(0);
  await render({ status: 'unavailable' });
  await click('Try again');
  expect(callbacks.onRetry).toHaveBeenCalledOnce();
  await render({ status: 'failed', message: 'Retained draft' });
  expect(node.textContent).toContain('Retained draft');
  await click('Try again');
  expect(callbacks.onSave).toHaveBeenCalledOnce();
  await render({ status: 'failed' });
  expect(node.textContent).toContain('Your profile could not be saved.');
  await render({ status: 'failed', avatarError: true, message: 'Choose a smaller image.' });
  expect(node.querySelector('section[aria-label="Account avatar"] [role="alert"]')?.textContent).toBe(
    'Choose a smaller image.',
  );
  await render({ status: 'conflict' });
  expect(node.textContent).toContain('Your draft is kept.');
  await click('Reload');
  expect(callbacks.onReviewLatest).toHaveBeenCalledOnce();
  await render({ status: 'conflict', latest: { ...person, name: 'New name' }, canKeepDraft: false });
  expect(node.textContent).toContain('New name');
  expect(node.textContent).toContain('Latest saved version');
  expect(node.textContent).not.toContain('Latest on this host');
  expect(
    Array.from(node.querySelectorAll('button')).find((entry) => entry.textContent === 'Keep my draft')?.disabled,
  ).toBe(true);
  await click('Use latest instead');
  expect(callbacks.onUseLatest).toHaveBeenCalledOnce();
  await render({ status: 'conflict', latest: person, canKeepDraft: true });
  await click('Keep my draft');
  expect(callbacks.onKeepDraft).toHaveBeenCalledOnce();
  await render({ status: 'saving' });
  expect(node.textContent).toContain('Saving…');
  await render({ status: 'saved' });
  expect(node.textContent).toContain('Saved. Changes reach new sessions.');
  await render({ avatar });
  await click('Replace image');
  await click('Remove image');
  expect(callbacks.onChooseImage).toHaveBeenCalledOnce();
  expect(callbacks.onRemoveImage).toHaveBeenCalledOnce();
  await render({ avatar: null });
  await click('Upload image');
  expect(callbacks.onChooseImage).toHaveBeenCalledTimes(2);
  await render({ picking: true, avatar: null, onChooseImage: undefined });
  expect(Array.from(node.querySelectorAll('button')).every((button) => button.disabled)).toBe(true);
  await render({});
  for (const [id, value] of [
    ['person-name', 'New'],
    ['person-role', 'Builder'],
    ['person-objective', 'Goal'],
    ['person-about', 'Details'],
  ]) {
    const input = node.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
    await act(async () => {
      const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  expect(callbacks.onChange).toHaveBeenCalledTimes(4);
});

it('keeps an account conflict draft editable but refuses another save until the latest hash is reviewed', async () => {
  let reads = 0;
  let writes = 0;
  const transport = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      writes++;
      return writes === 1
        ? Response.json({ error: 'Settings changed' }, { status: 409 })
        : Response.json({ ...person, source: 'account', hash: 'saved', name: 'My draft', role: 'Researcher' });
    }
    reads++;
    return Response.json({
      ...person,
      source: 'account',
      hash: reads === 1 ? 'original' : 'reviewed-latest',
      name: reads === 1 ? person.name : 'Another tab',
    });
  });
  const hook = await mount(api(transport));
  await act(async () => hook.value.onChange('occupation', 'Researcher'));
  await act(async () => hook.value.onSave());
  expect(hook.value.status).toBe('conflict');
  await act(async () => hook.value.onChange('name', 'My draft'));
  expect(hook.value.status).toBe('conflict');
  expect(hook.value.draft.name).toBe('My draft');
  await act(async () => hook.value.onSave());
  expect(writes).toBe(1);
  await act(async () => hook.value.onReviewLatest());
  expect(hook.value.latest?.name).toBe('Another tab');
  await act(async () => hook.value.onKeepDraft());
  await act(async () => hook.value.onSave());
  expect(jsonBody(transport.mock.calls.at(-1)?.[1]?.body)).toMatchObject({
    expectedHash: 'reviewed-latest',
    name: 'My draft',
  });
  expect(hook.value.status).toBe('saved');
});

it.each(['resolve', 'reject'] as const)(
  'ignores a late image picker %s after the account transport changes',
  async (outcome) => {
    let finish!: (avatar: string) => void;
    let fail!: (error: Error) => void;
    const picker = vi.fn(
      () =>
        new Promise<string>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    const first = api(async () => Response.json({ ...person, source: 'account', hash: 'first' }));
    const secondPerson = {
      ...person,
      id: 'u-abcdefabcdef',
      name: 'Other membership',
      source: 'account',
      hash: 'second',
    };
    const second = api(async () => Response.json(secondPerson));
    const hook = await mount(first, picker);
    await act(async () => hook.value.onChooseImage?.());
    expect(hook.value.picking).toBe(true);
    await hook.render(second);
    expect(hook.value.draft.name).toBe('Other membership');
    await act(async () => (outcome === 'resolve' ? finish(avatar) : fail(new Error('Old account picker failed'))));
    expect(hook.value.draft.name).toBe('Other membership');
    expect(hook.value.avatar).toBeNull();
    expect(hook.value.status).toBe('idle');
    expect(hook.value.picking).not.toBe(true);
    expect(hook.value.message).toBeUndefined();
  },
);

it.each(['http', 'network'] as const)(
  'keeps an account conflict draft when reviewing the latest version fails via %s',
  async (failure) => {
    let reads = 0;
    const transport = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return Response.json({ error: 'Settings changed' }, { status: 409 });
      if (++reads === 1) return Response.json({ ...person, source: 'account', hash: 'original' });
      return Response.json({ error: 'Unavailable' }, { status: 503 });
    });
    const client = api(transport);
    const reviewing: MyProfileApi = {
      ...client,
      // Keep the method's url and spec; only the call changes.
      me: Object.assign(
        (options?: Parameters<MyProfileApi['me']>[0]) =>
          failure === 'network' && reads > 0
            ? Promise.reject(new Error('Disconnected while reviewing'))
            : client.me(options),
        client.me,
      ),
    };
    const hook = await mount(reviewing);
    await act(async () => hook.value.onChange('occupation', 'Retained account draft'));
    await act(async () => hook.value.onSave());
    await act(async () => hook.value.onReviewLatest());
    expect(hook.value.status).toBe('conflict');
    expect(hook.value.latest).toBeUndefined();
    expect(hook.value.draft.occupation).toBe('Retained account draft');
    expect(hook.value.notice).toContain(failure === 'http' ? 'Your draft is kept' : 'Could not reach this host');
  },
);

it.each([true, false])('uses capability copy before the first profile response, Cloud: %s', async (cloud) => {
  const { createRoot } = await vi.importActual<{ createRoot: (container: Element) => TestRoot }>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let respond: ((response: Response) => void) | undefined;
  const pending = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const transport: ApiTransport = async () => pending;
  await act(async () =>
    root.render(
      createElement(
        'section',
        null,
        createElement('h1', null, 'My profile'),
        createElement(MyProfileSettings, {
          request: transport,
          requestWithStepUp: transport,
          isSignedInWorkerOrigin: cloud,
        }),
      ),
    ),
  );
  expect(node.textContent).toContain(cloud ? 'Loading your profile…' : 'Loading your profile from this host');
  if (cloud) {
    expect(node.querySelectorAll('h1, h2')).toHaveLength(1);
    expect(node.textContent).not.toContain('this host');
  }
  await act(async () => respond!(Response.json({ error: 'unavailable' }, { status: 503 })));
  expect(node.textContent).toContain(cloud ? 'Could not load your profile. Try again.' : 'host');
  if (cloud) expect(node.textContent).not.toContain('this host');
});
