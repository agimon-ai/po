import { Effect, Exit } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { CodexBackendInvalidPathError, CodexBackendNetworkError } from '../src/dataTypes/codexBackendErrors';
import { createCodexBackendService } from '../src/services/codexBackend';

function jwt(accountId = 'acct_123') {
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
  ).toString('base64url');
  return `header.${payload}.signature`;
}

describe('createCodexBackendService', () => {
  it('injects host credentials, locks base URL, and strips forbidden caller headers', async () => {
    const token = jwt('acct_abc');
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'x-codex-request-id': 'req_1' },
      }),
    );
    const service = createCodexBackendService({
      available: () => true,
      getAuth: vi.fn().mockResolvedValue({ auth: { apiKey: token } }),
      fetch,
    });

    const response = await Effect.runPromise(
      service.request({
        path: 'images/generations',
        headers: {
          Authorization: 'Bearer spoofed',
          'chatgpt-account-id': 'spoofed',
          Cookie: 'a=b',
          Host: 'evil.example',
          originator: 'po_image_gen',
        },
        body: JSON.stringify({ prompt: 'a cat' }),
      }),
    );

    expect(response).toEqual({
      status: 200,
      ok: true,
      headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-codex-request-id': 'req_1' },
      json: { ok: true },
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://chatgpt.com/backend-api/codex/images/generations',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          originator: 'po_image_gen',
          Authorization: `Bearer ${token}`,
          'chatgpt-account-id': 'acct_abc',
        },
      }),
    );
  });

  it('rejects escaping or absolute paths before reading credentials', async () => {
    const getAuth = vi.fn();
    const fetch = vi.fn();
    const service = createCodexBackendService({ available: () => true, getAuth, fetch });

    for (const bad of ['', '/alpha/search', '../other', 'https://evil.example/x', 'a?b=1', 'a#b']) {
      const exit = await Effect.runPromiseExit(service.request({ path: bad }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const reason = exit.cause.reasons[0];
        expect(reason?._tag === 'Fail' && reason.error instanceof CodexBackendInvalidPathError).toBe(true);
      }
    }
    expect(getAuth).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('redacts the OAuth token from backend error reasons', async () => {
    const token = jwt('acct_secret');
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { message: `Denied for token ${token}\nnow` } }), { status: 400 }),
      );
    const service = createCodexBackendService({
      available: () => true,
      getAuth: vi.fn().mockResolvedValue({ auth: { apiKey: token } }),
      fetch,
    });

    const response = await Effect.runPromise(service.request({ path: 'images/generations' }));
    expect(response.ok).toBe(false);
    expect(response.status).toBe(400);
    expect(response.errorReason).toBe('Denied for token [redacted] now');
    expect(response.errorReason).not.toContain(token);
  });

  it('maps HTTP 401 to PoFeatureAuthError and network errors to CodexBackendNetworkError', async () => {
    const token = jwt();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockRejectedValueOnce(Object.assign(new Error('down'), { cause: { code: 'ECONNRESET' } }));
    const service = createCodexBackendService({
      available: () => true,
      getAuth: vi.fn().mockResolvedValue({ auth: { apiKey: token } }),
      fetch,
    });

    await expect(
      Effect.runPromise(service.request({ path: 'alpha/search', loginMessage: 'Sign in please.' })),
    ).rejects.toMatchObject({
      name: 'PoFeatureAuthError',
      message: 'Sign in please.',
    });

    const netExit = await Effect.runPromiseExit(service.request({ path: 'alpha/search' }));
    expect(Exit.isFailure(netExit)).toBe(true);
    if (Exit.isFailure(netExit)) {
      const reason = netExit.cause.reasons[0];
      expect(reason?._tag === 'Fail' && reason.error instanceof CodexBackendNetworkError).toBe(true);
      if (reason?._tag === 'Fail' && reason.error instanceof CodexBackendNetworkError) {
        expect(reason.error.code).toBe('ECONNRESET');
      }
    }
  });
});

it('reauthorizes each attempt after credentials and fails closed at either guard stage', async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const getAuth = vi.fn(async () => ({ auth: { apiKey: jwt() } }));
  const backend = createCodexBackendService({ available: () => true, getAuth, fetch });
  const check = vi.fn(() => {});
  const poBeforeSend = vi.fn(async () => check);
  const request = backend.request({ path: 'alpha/search', poBeforeSend });
  await Effect.runPromise(request);
  expect(getAuth).toHaveBeenCalledBefore(poBeforeSend);
  expect(check).toHaveBeenCalledBefore(fetch);
  poBeforeSend.mockRejectedValueOnce(new Error('revoked'));
  await expect(Effect.runPromise(request)).rejects.toThrow();
  check.mockImplementationOnce(() => {
    throw new Error('stale');
  });
  await expect(Effect.runPromise(request)).rejects.toThrow();
  expect(poBeforeSend).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(1);
});
