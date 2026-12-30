import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  deletePasskey,
  remoteAccessStore,
  revokeTrustedNativeDevice,
} from '../../src/extensions/(frontend)/_lib/remoteAccessStore';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  remoteAccessStore.setState(() => ({ step: 'closed', busy: false }));
});

describe('trusted device removal behind a step-up', () => {
  it('explains a gesture that could not run instead of showing the hub refusal', async () => {
    // Node has no WebAuthn, so the challenged DELETE ends as `unsupported` without a retry.
    const fetch = vi.fn(async () =>
      Response.json({ error: 'Step-up required.', action: 'device.revoke' }, { status: 401 }),
    );
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;

    await revokeTrustedNativeDevice('phone-1');

    expect(fetch).toHaveBeenCalledOnce();
    expect(remoteAccessStore.state).toMatchObject({ busy: false, stepUp: 'unsupported' });
    expect(remoteAccessStore.state.error).toBeUndefined();
  });
});

describe('passkey removal', () => {
  it('deletes one passkey and reloads the list', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${input instanceof Request ? input.url : String(input)}`);
      if (init?.method === 'DELETE') return Response.json({ ok: true });
      return Response.json({ support: { supported: true }, credentials: [] });
    }) as unknown as typeof globalThis.fetch;

    await deletePasskey('key/1');

    expect(calls).toEqual(['DELETE /api/remote/passkeys/key%2F1', 'GET /api/remote/passkeys']);
    expect(remoteAccessStore.state).toMatchObject({ busy: false, passkeys: { count: 0, credentials: [] } });
    expect(remoteAccessStore.state.error).toBeUndefined();
  });
});
