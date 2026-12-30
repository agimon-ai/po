import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultRealtimeProvider } from '../src/services/clientMediaApi/sync';
import { createRealtimeRuntime } from '../src/services/realtimeRuntime';

const fileSystem = createNodePlatform().env(tmpdir());
const roots: string[] = [];
const call = { sdp: 'v=0\r\na=offer\r\n', instructions: '' };

async function agentDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'po-voice-runtime-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  // Pi 1.5.1 settles its auth and model store files in the background after the call rejects,
  // so a removal that races it sees ENOTEMPTY once; rm retries that.
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5 })));
});

describe('realtime host runtime', () => {
  it.each([true, false])(
    'reads Codex sign-in without inventing connector history (requested: %s)',
    async (requested) => {
      const directory = await agentDirectory();
      const payload = Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account-1' } }),
      ).toString('base64url');
      const access = `header.${payload}.signature`;
      await writeFile(
        join(directory, 'auth.json'),
        JSON.stringify({
          'openai-codex': {
            type: 'oauth',
            access,
            ...(requested ? { poScopes: ['api.connectors.invoke', 'api.connectors.read'] } : {}),
            refresh: 'refresh',
            expires: Date.now() + 3_600_000,
          },
        }),
        { mode: 0o600 },
      );
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response('v=0\r\na=answer\r\n', { headers: { location: '/backend-api/codex/realtime/calls/rtc_1' } }),
      );
      let model = 'first-host-model';
      const runtime = createRealtimeRuntime({
        path,
        hostSettings: async () => ({ projectTrust: 'ask', voice: { live: { model } } }),
        environment: { PI_CODING_AGENT_DIR: directory },
        fileSystem,
        fetch,
      });

      expect(await runtime.signedIn()).toBe(true);
      if (!requested) {
        await expect(runtime.provider.createCall(call, new AbortController().signal)).rejects.toThrow(
          'Settings > Providers',
        );
        expect(fetch).not.toHaveBeenCalled();
        return;
      }
      await expect(runtime.provider.createCall(call, new AbortController().signal)).resolves.toEqual({
        sdp: 'v=0\r\na=answer\r\n',
        callId: 'rtc_1',
      });
      expect(fetch.mock.calls[0]?.[1]?.body).toContain(model);
      model = 'updated-host-model';
      await runtime.provider.createCall(call, new AbortController().signal);
      expect(fetch.mock.calls[1]?.[1]?.body).toContain(model);
      const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${access}`);
      expect(headers.get('chatgpt-account-id')).toBe('account-1');
    },
  );

  it('points to Settings > Providers when nobody has signed in', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const runtime = createRealtimeRuntime({
      path,
      environment: { PI_CODING_AGENT_DIR: await agentDirectory() },
      hostSettings: async () => ({ projectTrust: 'ask' }),
      fileSystem,
      fetch,
    });

    await expect(runtime.provider.createCall(call, new AbortController().signal)).rejects.toThrow(
      'Settings > Providers',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('wires injected hostCrypto timingSafeEqual and path through standalone clientMediaApi and omits provider without path', () => {
    const timingSafeEqual = vi.fn(() => true);
    const providerWithCrypto = defaultRealtimeProvider(
      { scope: 'session', homeDirectory: tmpdir(), onNotice() {} },
      fileSystem,
      { timingSafeEqual },
      path,
    );
    const providerWithoutCrypto = defaultRealtimeProvider(
      { scope: 'session', homeDirectory: tmpdir(), onNotice() {} },
      fileSystem,
      undefined,
      path,
    );
    const providerWithoutPath = defaultRealtimeProvider(
      { scope: 'session', homeDirectory: tmpdir(), onNotice() {} },
      fileSystem,
    );
    expect(providerWithCrypto?.protocol).toBe('quicksilver');
    expect(providerWithoutCrypto?.protocol).toBe('quicksilver');
    expect(providerWithoutPath).toBeUndefined();
  });
});

describe('Live provider readiness', () => {
  it('requires qualification, consent and host credentials before selecting paid calls, never during readiness', async () => {
    const directory = await agentDirectory();
    const environment = { PI_CODING_AGENT_DIR: directory, OPENAI_API_KEY: 'sk-local' };
    const fetch = vi.fn<typeof globalThis.fetch>();
    const openai = { qualified: false, consent: vi.fn(() => true), socket: vi.fn() };
    let screenPlanner = false;
    let provider: 'auto' | 'openai-realtime' | 'codex-hybrid' = 'auto';
    const runtime = createRealtimeRuntime({
      path,
      environment,
      fileSystem,
      fetch,
      openai,
      hybrid: { qualified: true, localLoopback: () => undefined },
      hostSettings: async () => ({ projectTrust: 'ask', voice: { live: { provider, screenPlanner } } }),
    });
    const signal = new AbortController().signal;
    expect((await runtime.provider.select!()).terminationMode).toBe('client_peer_close');
    expect((await runtime.provider.select!()).protocol).toBe('quicksilver');
    expect((await runtime.provider.select!()).desktop).toBeUndefined();
    provider = 'openai-realtime';
    await expect(runtime.provider.select!()).rejects.toThrow('not qualified');
    provider = 'auto';
    openai.qualified = true;
    expect(await runtime.readiness(signal)).toBe(true);
    expect((await runtime.provider.select!()).terminationMode).toBe('server_hangup');
    expect((await runtime.provider.select!()).protocol).toBe('openai-realtime');
    openai.consent.mockReturnValue(false);
    expect((await runtime.provider.select!()).protocol).toBe('quicksilver');
    provider = 'openai-realtime';
    await expect(runtime.readiness(signal)).rejects.toThrow('billing consent');
    openai.consent.mockReturnValue(true);
    environment.OPENAI_API_KEY = '';
    await expect(runtime.readiness(signal)).rejects.toThrow('API key');
    await writeFile(join(directory, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'sk-disk' } }));
    expect(await runtime.readiness(signal)).toBe(true);
    provider = 'codex-hybrid';
    expect((await runtime.provider.select!()).planScreen).toBeUndefined();
    expect((await runtime.provider.select!()).desktop).toBeUndefined();
    screenPlanner = true;
    expect((await runtime.provider.select!()).planScreen).toBeTypeOf('function');
    expect((await runtime.provider.select!()).protocol).toBe('quicksilver');
    expect((await runtime.provider.select!()).desktop).toMatchObject({ provider, model: 'gpt-6.1-terra' });
    await expect(runtime.readiness(AbortSignal.abort())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(openai.socket).not.toHaveBeenCalled();
  });
});
