import { expect, test, vi } from 'vitest';

import { PoFeatureAuthError } from '../src/dataTypes/PoFeatureAuthError';
import { CODEX_PROVIDER_ID } from '../src/schemas/featureAuth';
import { accountIdOf, chatgptCredentials, readBoundedJson } from '../src/services/chatgptAuth';

test('masks provider read failures but preserves public auth refusals', async () => {
  const available = () => true;
  const providerId = CODEX_PROVIDER_ID;
  const readFailure = new Error('private provider detail');
  await expect(
    chatgptCredentials({ available, getAuth: () => Promise.reject(readFailure) }, 'Sign in'),
  ).rejects.toMatchObject({ message: 'Sign in', authFailure: { kind: 'sign_in_required', providerId } });

  const refusal = new PoFeatureAuthError({
    message: 'Missing scope',
    authFailure: { kind: 'missing_scope', providerId },
  });
  await expect(chatgptCredentials({ available, getAuth: () => Promise.reject(refusal) }, 'Sign in')).rejects.toBe(
    refusal,
  );
});

test('forwards cancellation and ignores late provider settlement', async () => {
  const controller = new AbortController();
  let settle: (() => void) | undefined;
  const provider = new Promise<undefined>((resolve) => {
    settle = () => resolve(undefined);
  });
  const getAuth = vi.fn((_signal?: AbortSignal) => provider);
  const result = chatgptCredentials({ available: () => true, getAuth }, 'Sign in', controller.signal);
  await vi.waitFor(() => expect(getAuth).toHaveBeenCalledOnce());
  const signal = getAuth.mock.calls[0]?.[0];
  const reason = new Error('Caller cancelled');
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  expect(signal?.aborted).toBe(true);
  settle?.();
});

test('keeps availability defects distinct from sign-in refusals without exposing their cause', async () => {
  const getAuth = vi.fn();
  const available = () => {
    throw new Error('Private availability detail');
  };
  const failure = await chatgptCredentials({ available, getAuth }, 'Sign in').catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty('message', 'Unable to read ChatGPT credentials.');
  expect(failure).not.toHaveProperty('cause');
  expect(failure).not.toHaveProperty('authFailure');
  expect(getAuth).not.toHaveBeenCalled();
});

test('decodes split UTF-8 within the byte limit and reads URL-safe account claims', async () => {
  const bytes = new TextEncoder().encode('"🌏"');
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    }),
  );
  await expect(readBoundedJson(response, bytes.length)).resolves.toBe('🌏');
  await expect(readBoundedJson(new Response(bytes), bytes.length - 1)).rejects.toThrow('too large');
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_1' }, label: '🌏' };
  expect(accountIdOf(`a.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.b`)).toBe('acct_1');
  expect(accountIdOf('a.!.b')).toBeUndefined();
});
