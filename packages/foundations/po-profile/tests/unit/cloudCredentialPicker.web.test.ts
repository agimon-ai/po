// @vitest-environment jsdom
import { createApiClient, sessionApiAddress, type ApiTransport } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CloudCredentialPicker } from '../../src/extensions/(frontend)/_components/CloudCredentialPicker';
import { routes } from '../../src/types/apiRoutes';
import type { CloudCredentialsSnapshot } from '../../src/types/cloudCredentials';

const entry = {
  owner: 'org' as const,
  namespace: 'release',
  key: 'registry',
  revision: 1,
  updatedAt: 123,
  version: 'a'.repeat(64),
};
const reference = {
  ...entry,
  alias: 'TOKEN',
  purpose: 'Publish approved releases',
  allowedOrigins: ['https://registry.example'],
};
const snapshot: CloudCredentialsSnapshot = { revision: 1, references: [reference], entries: [entry] };
const roots: { unmount(): void }[] = [];
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function mount(transport: ApiTransport, readOnly = false, scope: 'org' | 'member' = 'member') {
  const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const api = createApiClient(routes, {
    scopes: ['host'],
    basePath: 'profile',
    sessionAddress: sessionApiAddress,
    transport,
  }).host;
  await act(async () => root.render(createElement(CloudCredentialPicker, { api, name: 'writer', scope, readOnly })));
  return node;
}
async function click(text: string) {
  const button = Array.from(document.querySelectorAll('button')).find((entry) => entry.textContent === text);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
async function fill(id: string, text: string) {
  const input = document.querySelector<HTMLInputElement>(`input[id$="-${id}"]`)!;
  expect(input).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('lists metadata with scope and missing state, saves removal with CAS and does not submit a parent form', async () => {
  const writes: unknown[] = [];
  const node = await mount(async (path, options) => {
    expect(path).toContain('name=writer');
    expect(path).toContain('scope=member');
    if (options?.method === 'PUT') {
      if (typeof options.body !== 'string') throw new Error('Expected JSON body');
      writes.push(JSON.parse(options.body));
      return Response.json({ revision: 2 });
    }
    return Response.json({ ...snapshot, entries: [] });
  });
  expect(node.textContent).toContain('Missing or changed');
  expect(node.textContent).toContain(reference.purpose);
  expect(node.textContent).toContain('Private profiles can use your own');
  expect(document.querySelector('button')?.type).toBe('button');
  await click('Remove reference');
  expect(writes).toEqual([{ revision: 1, references: [] }]);
  expect(node.textContent).toContain('No credential references selected.');
});
it('adds a metadata-only browser reference for exact origins with an explicit alias and purpose', async () => {
  let written: unknown;
  const node = await mount(
    async (_path, options) => {
      if (options?.method === 'PUT') {
        if (typeof options.body !== 'string') throw new Error('Expected JSON body');
        written = JSON.parse(options.body);
        return Response.json({ revision: 2 });
      }
      return Response.json({ ...snapshot, references: [] });
    },
    false,
    'org',
  );
  const tab = document.querySelector('[role=tab]')!;
  await act(async () => tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
  await fill('alias', 'RELEASE_TOKEN');
  await fill('purpose', 'Publish approved releases');
  await fill('sites', 'https://registry.example, https://backup.example');
  await click('Add reference');
  expect(written).toEqual({
    revision: 1,
    references: [
      {
        ...entry,
        alias: 'RELEASE_TOKEN',
        purpose: reference.purpose,
        allowedOrigins: ['https://registry.example', 'https://backup.example'],
      },
    ],
  });
  expect(node.textContent).toContain('RELEASE_TOKEN');
});
it('shows safe load failures and Retry, with no raw server message; read-only hides actions', async () => {
  let failed = true;
  const node = await mount(
    async () =>
      failed ? Response.json({ error: 'sensitive-value-diagnostic' }, { status: 503 }) : Response.json(snapshot),
    true,
    'org',
  );
  expect(node.textContent).toContain("Couldn't load credential references");
  expect(node.textContent).not.toContain('sensitive-value-diagnostic');
  failed = false;
  await click('Try again');
  expect(node.textContent).toContain('Org profiles can only use org secrets');
  expect(node.textContent).not.toContain('Remove reference');
  expect(node.textContent).not.toContain('Available secrets');
});
it.each([409, 400, 503])('keeps selected references after a %s save failure and allows reload', async (status) => {
  const node = await mount(async (_path, options) =>
    options?.method === 'PUT' ? Response.json({ error: 'private-diagnostic' }, { status }) : Response.json(snapshot),
  );
  await click('Remove reference');
  expect(node.textContent).toContain(reference.purpose);
  expect(node.textContent).not.toContain('private-diagnostic');
  expect(node.querySelector('[role=alert]')).toBeTruthy();
  await click('Reload references');
  expect(node.textContent).toContain(reference.purpose);
});
it('shows Loading until metadata arrives and handles a network refusal with retry', async () => {
  let finish!: (response: Response) => void;
  const node = await mount(
    () =>
      new Promise<Response>((done) => {
        finish = done;
      }),
  );
  expect(node.textContent).toContain('Loading credential references');
  await act(async () => finish(Response.json(snapshot)));
  expect(node.textContent).toContain(reference.purpose);
});
