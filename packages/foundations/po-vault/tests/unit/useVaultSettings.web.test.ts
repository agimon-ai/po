/// <reference lib="dom" />
// @vitest-environment jsdom
import { t, type SettingsPanelProps } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useVaultSettings } from '../../src/extensions/(frontend)/setting/_components/useVaultSettings';

const org = {
  canManageVault: true,
  protection: 'account',
  account: true,
  cloud: { owner: 'org', canManage: true },
  entries: [{ namespace: 'release', key: 'org-token', revision: 1, updatedAt: 123, shared: true }],
};
const personal = {
  canManageVault: true,
  protection: 'account',
  account: false,
  cloud: { owner: 'member', canManage: true },
  entries: [{ namespace: 'research', key: 'own-token', revision: 1, updatedAt: 123, shared: false }],
};
const roots: { render(node: ReactNode): void; unmount(): void }[] = [];
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function mount(
  request: SettingsPanelProps['request'],
  requestWithStepUp: SettingsPanelProps['requestWithStepUp'] = request,
  environmentId?: string,
) {
  const { createRoot } = await vi.importActual<{ createRoot(node: Element): (typeof roots)[number] }>(
    'react-dom/client',
  );
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let current: ReturnType<typeof useVaultSettings> | undefined;
  function Probe() {
    current = useVaultSettings({ request, requestWithStepUp, environmentId } as SettingsPanelProps, t);
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  return {
    get value() {
      if (!current) throw new Error('Not rendered');
      return current;
    },
  };
}
it('defaults hosted Vault to Personal, then writes only to that partition without values in snapshots', async () => {
  const writes: { path: string; body: unknown }[] = [];
  const request = vi.fn<SettingsPanelProps['request']>(async (path, options) => {
    if (options?.method === 'PUT') {
      if (typeof options.body !== 'string') throw new Error('Expected JSON');
      writes.push({ path, body: JSON.parse(options.body) });
      return Response.json({ revision: 1 });
    }
    return Response.json(path.includes('/member/') ? personal : org);
  });
  const hook = await mount(request);
  await act(async () => {
    hook.value.slot.onSelectEnvironment('default', 'Default');
    hook.value.slot.onViewChange('browse');
  });
  expect(hook.value.accounts).toBeUndefined();
  expect(hook.value.cloud?.owner).toBe('member');
  expect(hook.value.entries?.[0]?.key).toBe('own-token');
  await act(async () => hook.value.onAdd());
  await act(async () => {
    hook.value.onDraftChange('namespace', 'research');
    hook.value.onDraftChange('key', 'new-token');
    hook.value.onDraftChange('value', 'disposable-input');
  });
  await act(async () => hook.value.onSubmit());
  expect(writes).toEqual([
    {
      path: '/api/plugins/vault/member/entries',
      body: {
        environmentId: 'default',
        namespace: 'research',
        key: 'new-token',
        text: 'disposable-input',
        expectRevision: null,
        shared: false,
      },
    },
  ]);
  expect(hook.value.dialog).toBeUndefined();
});
it.each(['replace', 'remove', 'move'] as const)(
  'keeps computer %s behavior and addresses only the selected side',
  async (action) => {
    const writes: { path: string; method?: string; body?: unknown }[] = [];
    const request = vi.fn<SettingsPanelProps['request']>(async (path, options) => {
      if (options?.method) {
        writes.push({
          path,
          method: options.method,
          ...(typeof options.body === 'string' ? { body: JSON.parse(options.body) } : {}),
        });
        return Response.json({ ok: true });
      }
      return Response.json({ canManageVault: true, protection: 'file', account: true, entries: personal.entries });
    });
    const hook = await mount(request);
    expect(hook.value.cloud).toBeUndefined();
    await act(async () => hook.value.onSubmit());
    const entry = hook.value.entries![0]!;
    await act(async () => {
      if (action === 'replace') hook.value.onReplace(entry);
      else if (action === 'remove') hook.value.onRemove(entry);
      else hook.value.onMove(entry);
    });
    await act(async () => hook.value.onDraftChange('value', 'replacement'));
    await act(async () => hook.value.onSubmit());
    expect(writes).toHaveLength(1);
    if (action === 'replace')
      expect(writes[0]).toMatchObject({
        method: 'PUT',
        body: { text: 'replacement', expectRevision: 1, shared: false },
      });
    else if (action === 'remove')
      expect(writes[0]).toMatchObject({ method: 'DELETE', path: expect.stringContaining('shared=false') });
    else expect(writes[0]).toMatchObject({ method: 'POST', body: { shared: true, revision: 1 } });
  },
);
it('validates required fields, preserves sharing on field errors and clears refused drafts', async () => {
  let failure = 'field';
  const write = vi.fn<SettingsPanelProps['request']>(async () => {
    if (failure === 'network') throw new Error('private-diagnostic');
    if (failure === 'body') return new Response('not-json', { status: 503 });
    return Response.json(
      {
        error: 'Enter a value to save.',
        field: 'value',
      },
      { status: 400 },
    );
  });
  const hook = await mount(
    async () => Response.json({ canManageVault: true, protection: 'file', account: true, entries: [] }),
    write,
  );
  await act(async () => hook.value.onAdd());
  await act(async () => {
    hook.value.onShareNewChange(true);
    hook.value.onQueryChange('query');
  });
  await act(async () => hook.value.onSubmit());
  expect(write).not.toHaveBeenCalled();
  for (const kind of ['field', 'body', 'network']) {
    if (kind === 'network') {
      await act(async () => hook.value.onRetry());
      await act(async () => hook.value.onAdd());
    }
    failure = kind;
    await act(async () => {
      hook.value.onDraftChange('namespace', 'svc');
      hook.value.onDraftChange('key', 'token');
      hook.value.onDraftChange('value', 'synthetic');
    });
    await act(async () => hook.value.onSubmit());
    expect(hook.value.draft.value).toBe('');
    if (kind === 'field') {
      expect(hook.value.dialog?.kind).toBe('add');
      expect(hook.value.draftError?.field).toBe('value');
      expect(JSON.parse(write.mock.calls[0]![1]?.body as string)).toMatchObject({ shared: true });
    } else {
      expect(hook.value.dialog).toBeUndefined();
      expect(hook.value.notice ?? hook.value.error).not.toContain('private-diagnostic');
    }
  }
  expect(write).toHaveBeenCalledTimes(3);
  expect(hook.value.canManage).toBe(false);
  await act(async () => hook.value.onCancel());
  expect(hook.value.dialog).toBeUndefined();
  expect(hook.value.query).toBe('query');
});
it('shows failed initial requests and recovers with Retry', async () => {
  let failure = true;
  const hook = await mount(async (path) =>
    failure
      ? Response.json({ error: 'Po could not open the vault. Try again in a moment.' }, { status: 503 })
      : Response.json(path.includes('/member/') ? personal : org),
  );
  expect(hook.value.error).toBeTruthy();
  failure = false;
  await act(async () => hook.value.onRetry());
  expect(hook.value.error).toBeUndefined();
});
it('prevents scope changes, cancellation and duplicate submits while a save is pending', async () => {
  let finish!: (response: Response) => void;
  const write = vi.fn<SettingsPanelProps['request']>(
    () =>
      new Promise<Response>((done) => {
        finish = done;
      }),
  );
  const hook = await mount(async (path) => Response.json(path.includes('/member/') ? personal : org), write);
  await act(async () => hook.value.onAdd());
  await act(async () => {
    hook.value.onDraftChange('namespace', 'svc');
    hook.value.onDraftChange('key', 'token');
    hook.value.onDraftChange('value', 'synthetic');
  });
  await act(async () => hook.value.onSubmit());
  expect(hook.value.draft.value).toBe('');
  await act(async () => {
    hook.value.slot.onSelectEnvironment('work');
    expect(hook.value.changeSection()).toBe(false);
    hook.value.onOwnerChange?.('org');
    hook.value.onCancel();
    hook.value.onSubmit();
  });
  expect(hook.value.environmentId).toBe('default');
  expect(hook.value.cloud?.owner).toBe('member');
  expect(hook.value.dialog?.kind).toBe('add');
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => finish(Response.json({ revision: 1 })));
  expect(hook.value.busy).toBe(false);
});

it('does not let an older Org response replace a newer Personal selection', async () => {
  let hold = false;
  let finish!: (response: Response) => void;
  const request = vi.fn<SettingsPanelProps['request']>(async (path) => {
    if (hold && !path.includes('/member/')) {
      hold = false;
      return new Promise<Response>((done) => {
        finish = done;
      });
    }
    return Response.json(path.includes('/member/') ? personal : org);
  });
  const hook = await mount(request);
  hold = true;
  await act(async () => hook.value.onOwnerChange?.('org'));
  expect(hook.value.entries).toBeUndefined();
  expect(hook.value.cloud?.owner).toBe('org');
  await act(async () => hook.value.onOwnerChange?.('member'));
  expect(hook.value.cloud?.owner).toBe('member');
  await act(async () => finish(Response.json(org)));
  expect(hook.value.cloud?.owner).toBe('member');
  expect(hook.value.entries?.[0]?.key).toBe('own-token');
});

const deviceEntry = {
  namespace: 'reports',
  key: 'token',
  shared: false,
  revision: 7,
  sourceId: 'default',
  holder: 'device',
  updatedAt: 123,
};
const device = {
  environmentId: 'default',
  protection: 'file',
  account: false,
  canManageVault: true,
  entries: [deviceEntry],
};
it('opens Manage directly in the linked environment without first reading Default', async () => {
  const request = vi.fn<SettingsPanelProps['request']>(async () =>
    Response.json({ ...device, environmentId: 'work', entries: [] }),
  );
  const hook = await mount(request, request, 'work');
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/plugins/vault/entries?environmentId=work']);
  expect(hook.value.environmentId).toBe('work');
  expect(hook.value.entries).toEqual([]);
});
it('does not present Default entries when the host ignores an environment link', async () => {
  const request = vi.fn<SettingsPanelProps['request']>(async () => Response.json(device));
  const hook = await mount(request, request, 'work');
  expect(hook.value.error).toBeTruthy();
  expect(hook.value.entries ?? []).toEqual([]);
  expect(request).toHaveBeenCalledOnce();
});
it('shares search and navigation with a mounted environment fill without changing scope', async () => {
  const request = vi.fn<SettingsPanelProps['request']>(async () => Response.json(device));
  const hook = await mount(request);
  const slot = hook.value.slot;
  await act(async () => {
    slot.onQueryChange('region');
    slot.onViewChange('detail');
  });
  expect(hook.value.query).toBe('region');
  expect(hook.value.environmentView).toBe('detail');
  expect(hook.value.accounts).toBeUndefined();
  await act(async () => slot.onViewChange('browse'));
  expect(hook.value.slot.query).toBe('region');
  expect(hook.value.accounts).toBeUndefined();
  await act(async () => slot.onSelectEnvironment('default', 'Default'));
  expect(hook.value.accounts).toStrictEqual({ environmentId: 'default', environmentLabel: 'Default', query: 'region' });
  await act(async () => slot.onViewChange(undefined));
  expect(hook.value.environmentView).toBeUndefined();
  expect(hook.value.accounts).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
});
it('browses scoped names, creates overrides without touching Default and drops drafts on conflict and navigation', async () => {
  const write = vi.fn<SettingsPanelProps['request']>(async () => Response.json({ error: 'changed' }, { status: 409 }));
  const request = vi.fn<SettingsPanelProps['request']>(async (path) =>
    Response.json(
      path.endsWith('environmentId=work')
        ? { ...device, environmentId: 'work', entries: [{ ...deviceEntry, inherited: true }] }
        : device,
    ),
  );
  const hook = await mount(request, write);
  await act(async () => hook.value.onSelectEnvironment?.('work', 'Work'));
  const entry = hook.value.entries![0]!;
  await act(async () => hook.value.onRemove(entry));
  expect(hook.value.dialog).toBeUndefined();
  await act(async () => hook.value.onReplace(entry));
  expect(hook.value.draft.value).toBe('');
  await act(async () => hook.value.onDraftChange('value', 'synthetic'));
  await act(async () => hook.value.onSubmit());
  expect(JSON.parse(write.mock.calls[0]![1]?.body as string)).toMatchObject({
    environmentId: 'work',
    expectRevision: null,
    text: 'synthetic',
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(hook.value.canManage).toBe(false);
  await act(async () => hook.value.onReplace(entry));
  expect(hook.value.dialog).toBeUndefined();
  expect(hook.value.notice).toBeTruthy();
  await act(async () => hook.value.onRetry());
  expect(hook.value.notice).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenCalledOnce();
  expect(hook.value.draft.value).toBe('');
  await act(async () => hook.value.onAdd());
  await act(async () => hook.value.onDraftChange('value', 'synthetic'));
  await act(async () => hook.value.onSelectEnvironment?.('default'));
  expect(hook.value.dialog).toBeUndefined();
  expect(hook.value.draft.value).toBe('');
});
it.each([false, undefined])('denies unconfirmed authority %s', async (canManageVault) => {
  const write = vi.fn<SettingsPanelProps['request']>();
  const hook = await mount(async () => Response.json({ ...device, canManageVault }), write);
  await act(async () => {
    hook.value.slot.onSelectEnvironment('default', 'Default');
    hook.value.slot.onViewChange('browse');
  });
  expect(hook.value.accounts).toBeUndefined();
  await act(async () => hook.value.onAdd());
  expect(hook.value.dialog).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
});
it.each(['undo', 'commit'] as const)('redacts a failed removal diagnostic: %s', async (operation) => {
  vi.useFakeTimers();
  const pendingRemoval = { id: 'private-id', undoUntil: Date.now() + 1000 };
  const failure = new TypeError('private-message');
  failure.name = 'private-name';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const hook = await mount(
      async () => Response.json({ ...device, entries: [{ ...deviceEntry, pendingRemoval }] }),
      async () => {
        throw failure;
      },
    );
    if (operation === 'undo') await act(async () => hook.value.onUndo?.(hook.value.entries![0]!));
    await act(async () => vi.advanceTimersByTimeAsync(1001));
    expect(warn.mock.calls).toEqual([['Vault removal failed', { operation, kind: 'TypeError' }]]);
    expect(hook.value.error).toBe('The request did not reach Po on your computer.');
  } finally {
    warn.mockRestore();
  }
});

it.each(['undo', 'commit'] as const)('reconciles persisted removal on mount: %s', async (action) => {
  vi.useFakeTimers();
  const undoUntil = Date.now() + 1000;
  const write = vi.fn<SettingsPanelProps['request']>(async () => Response.json({ ok: true }));
  const hook = await mount(
    async () =>
      Response.json({
        ...device,
        entries: write.mock.calls.length ? [] : [{ ...deviceEntry, pendingRemoval: { id: 'opaque', undoUntil } }],
      }),
    write,
  );
  await act(async () => vi.advanceTimersByTimeAsync(999));
  expect(write).not.toHaveBeenCalled();
  if (action === 'undo') await act(async () => hook.value.onUndo?.(hook.value.entries![0]!));
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(write).toHaveBeenCalledTimes(1);
  const [path, options] = write.mock.calls[0]!;
  expect(path).toBe('/api/plugins/vault/entries/' + action);
  expect(options?.method).toBe('POST');
  expect(JSON.parse(options?.body as string)).toEqual({
    environmentId: 'default',
    namespace: 'reports',
    key: 'token',
    revision: 7,
    id: 'opaque',
  });
});

it('resets only the scoped revision and rejects stale callbacks after navigation', async () => {
  const write = vi.fn<SettingsPanelProps['request']>(async () => Response.json({ ok: true }));
  const hook = await mount(
    async (path) =>
      Response.json(
        path.endsWith('environmentId=work')
          ? {
              ...device,
              environmentId: 'work',
              entries: [
                {
                  ...deviceEntry,
                  sourceId: 'work',
                  afterReset: { sourceId: 'default', holder: 'device', revision: 1 },
                },
              ],
            }
          : device,
      ),
    write,
  );
  await act(async () => hook.value.onSelectEnvironment?.('work'));
  await act(async () => hook.value.onRemove(hook.value.entries![0]!));
  const oldSubmit = hook.value.onSubmit;
  await act(async () => oldSubmit());
  const [path, options] = write.mock.calls[0]!;
  expect(options?.method).toBe('DELETE');
  const params = new URL(path, 'https://example.test').searchParams;
  expect(Object.fromEntries(params)).toEqual({
    environmentId: 'work',
    key: 'token',
    namespace: 'reports',
    revision: '7',
    shared: 'false',
  });
  await act(async () => hook.value.onSelectEnvironment?.('default'));
  await act(async () => oldSubmit());
  expect(write).toHaveBeenCalledTimes(1);
});
it('does not offer a removal operation for a remote holder or a mismatched snapshot', async () => {
  vi.useFakeTimers();
  const write = vi.fn<SettingsPanelProps['request']>();
  const hook = await mount(
    async () =>
      Response.json({
        ...device,
        account: true,
        entries: [
          {
            ...deviceEntry,
            shared: true,
            holder: 'account',
            pendingRemoval: { id: 'remote', undoUntil: Date.now() + 100 },
          },
        ],
      }),
    write,
  );
  await act(async () => hook.value.onUndo?.(hook.value.entries![0]!));
  await act(async () => vi.advanceTimersByTimeAsync(200));
  await act(async () => hook.value.onSelectEnvironment?.('work'));
  expect(hook.value.error).toBeTruthy();
  expect(hook.value.canManage).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it('locks local rows and the environment slot until account retry succeeds', async () => {
  let offline = true;
  const write = vi.fn();
  const hook = await mount(
    async () =>
      Response.json({
        protection: 'file',
        account: !offline,
        accountOffline: offline,
        canManageVault: true,
        entries: personal.entries,
      }),
    write,
  );
  await act(async () => {
    hook.value.slot.onSelectEnvironment('default', 'Default');
    hook.value.slot.onViewChange('browse');
  });
  expect(hook.value.accounts).toBeUndefined();
  expect(hook.value.accountOffline).toBe(true);
  expect(hook.value.entries).toEqual(personal.entries);
  expect(hook.value.slot.canManage).toBe(false);
  await act(async () => hook.value.onAdd());
  expect(hook.value.dialog).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
  offline = false;
  await act(async () => hook.value.onRetry());
  expect(hook.value.canManage).toBe(true);
});

it('fences pending reads across environment and tab changes without clearing a newer write', async () => {
  let staleScope!: (value: Response) => void;
  let staleTab!: (value: Response) => void;
  let finish!: (value: Response) => void;
  const request = vi
    .fn<SettingsPanelProps['request']>(async () => Response.json({ ...device, environmentId: 'work' }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          staleScope = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          staleTab = resolve;
        }),
    );
  const hook = await mount(
    request,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => hook.value.slot.onSelectEnvironment('work', 'Work'));
  await act(async () => {
    expect(hook.value.changeSection()).toBe(true);
  });
  expect(hook.value.entries).toEqual(device.entries);
  await act(async () => hook.value.onRemove(hook.value.entries![0]!));
  await act(async () => hook.value.onSubmit());
  await act(async () => {
    staleScope(Response.json(device));
    staleTab(Response.json({ ...device, environmentId: 'work', entries: [] }));
  });
  expect(hook.value.entries).toEqual(device.entries);
  expect(hook.value.busy).toBe(true);
  await act(async () => finish(Response.json({ ok: true })));
  expect(hook.value.busy).toBe(false);
});

it.each(['cancelled', 'uncertain', 'gateway timeout'])(
  'discards the %s replacement and never replays it',
  async (kind) => {
    const read = vi.fn(async () => Response.json(device));
    const write = vi.fn(async () => {
      if (kind === 'cancelled') return Response.json({ action: 'vault' }, { status: 401 });
      if (kind === 'gateway timeout') return new Response(null, { status: 504 });
      throw new Error('private');
    });
    const hook = await mount(read, write);
    await act(async () => hook.value.onReplace(hook.value.entries![0]!));
    expect(hook.value.draft.value).toBe('');
    await act(async () => hook.value.onDraftChange('value', 'synthetic'));
    const submit = hook.value.onSubmit;
    await act(async () => submit());
    expect(read).toHaveBeenCalledTimes(kind === 'cancelled' ? 1 : 2);
    expect(hook.value.draft.value).toBe('');
    expect(hook.value.dialog).toBeUndefined();
    expect(hook.value.busy).toBe(false);
    expect(hook.value.canManage).toBe(false);
    await act(async () => hook.value.onRetry());
    await act(async () => submit());
    expect(write).toHaveBeenCalledOnce();
    expect(hook.value.canManage).toBe(true);
  },
);

it('keeps one selector through conflict and retry, scopes accounts to Secrets, and restores override focus', async () => {
  const { VaultSettingsPanel } = await vi.importActual<{
    VaultSettingsPanel: (props: SettingsPanelProps) => ReactNode;
  }>('../../src/extensions/(frontend)/setting/_components/VaultSettingsPanel');
  const { createRoot } = await vi.importActual<{ createRoot(node: Element): (typeof roots)[number] }>(
    'react-dom/client',
  );
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  let slot!: ReturnType<typeof useVaultSettings>['slot'];
  const request = vi.fn(async (_path: string) =>
    Response.json({ ...device, environmentId: 'work', entries: [{ ...deviceEntry, inherited: true }] }),
  );
  const write = vi.fn(async () => Response.json({ error: 'conflict' }, { status: 409 }));
  const renderSlot = (id: string, props: object) => {
    if (id === 'vault.environment') {
      slot = props as typeof slot;
      return createElement('button', { id: 'vault-secrets-tab' }, 'Selector');
    }
    return createElement('span', { id: 'accounts' }, 'Accounts');
  };
  await act(async () =>
    root.render(
      createElement(VaultSettingsPanel, {
        environmentId: 'work',
        request,
        requestWithStepUp: write,
        renderSlot,
      } as SettingsPanelProps),
    ),
  );
  await act(async () => {
    slot.onViewChange('browse');
    slot.onSelectEnvironment('work', 'Production');
  });
  const selector = node.querySelector('#vault-secrets-tab');
  expect(selector).not.toBeNull();
  expect(slot.explorer?.secretCount).toBe(1);
  expect(node.querySelector('#accounts')).not.toBeNull();
  await act(async () => slot.explorer?.onSectionChange('access'));
  expect(node.querySelector('input[type=search]')).toBeNull();
  expect(node.querySelector('#accounts')).toBeNull();
  expect(node.textContent).toContain('Vault protection');
  await act(async () => slot.explorer?.onSectionChange('secrets'));
  expect(node.textContent).toContain('From Default');
  const override = Array.from(node.querySelectorAll('button')).find((button) => button.textContent === 'Override')!;
  await act(async () => override.click());
  const field = document.querySelector<HTMLInputElement>('input[type=password]')!;
  expect(document.activeElement).toBe(field);
  expect(node.querySelector('#accounts')).toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await vi.waitFor(() => expect(document.activeElement).toBe(override));
  await act(async () => override.click());
  const next = document.querySelector<HTMLInputElement>('input[type=password]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(next, 'synthetic');
    next.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => next.form!.requestSubmit());
  expect(write).toHaveBeenCalledOnce();
  expect(node.querySelector('#vault-secrets-tab')).toBe(selector);
  expect(node.querySelector('[role=alert]')?.textContent).toContain('Reload');
  expect(slot.explorer?.secretCount).toBeUndefined();
  const retry = Array.from(node.querySelectorAll('button')).find((button) => button.textContent === 'Retry')!;
  await act(async () => retry.click());
  expect(slot.explorer?.secretCount).toBe(1);
  // The Access tab also fetches layer settings. Only the initial load and retry should read entries.
  const entries = request.mock.calls.map(([path]) => path).filter((path) => !path.includes('/layers'));
  expect(entries).toEqual([
    '/api/plugins/vault/entries?environmentId=work',
    '/api/plugins/vault/entries?environmentId=work',
  ]);
});

it('rejects undo at the deadline and cancels the old scope timer on navigation', async () => {
  vi.useFakeTimers();
  const pendingRemoval = { id: 'opaque', undoUntil: Date.now() + 1000 };
  const request = vi.fn<SettingsPanelProps['request']>(async (path) =>
    Response.json(
      path.endsWith('=work')
        ? { ...device, environmentId: 'work', entries: [] }
        : { ...device, entries: [{ ...deviceEntry, pendingRemoval }] },
    ),
  );
  const write = vi.fn();
  const hook = await mount(request, write);
  const entry = hook.value.entries![0]!;
  vi.setSystemTime(pendingRemoval.undoUntil);
  await act(async () => hook.value.onUndo?.(entry));
  await act(async () => hook.value.slot.onSelectEnvironment('work'));
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(write).not.toHaveBeenCalled();
});

it('reports only fixed warnings when submission and reconciliation both throw', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const request = vi
      .fn<SettingsPanelProps['request']>()
      .mockResolvedValueOnce(Response.json({ canManageVault: true, protection: 'file', account: true, entries: [] }))
      .mockRejectedValue(new Error('private-diagnostic'));
    const hook = await mount(request);
    await act(async () => hook.value.onAdd());
    await act(async () => {
      hook.value.onDraftChange('namespace', 'svc');
      hook.value.onDraftChange('key', 'token');
      hook.value.onDraftChange('value', 'synthetic');
    });
    await act(async () => hook.value.onSubmit());
    expect(warn.mock.calls).toEqual([['Vault settings submission failed'], ['Vault settings load failed']]);
    expect(hook.value.dialog).toBeUndefined();
    expect(hook.value.canManage).toBe(false);
  } finally {
    warn.mockRestore();
  }
});
