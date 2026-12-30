import { expect, it, vi } from 'vitest';

import { createBrowserAccount } from '../../src/services/browserAccount';
import { browserEnrollment } from '../../src/services/browserEnrollment';

it('requires owner confirmation and rechecks the exact active unrestricted browser key for every host step', async () => {
  const issuer = 'https://cloud.example';
  const account = createBrowserAccount({ issuer });
  const input = {
    issuer,
    subject: 'me',
    deviceId: 'key',
    publicKey: 'spki',
    confirmed: true,
    path: '/api/remote/browser-start',
  };
  const valid = {
    deviceId: 'key',
    publicKey: 'spki',
    trust: 'approved',
    assurance: 'software',
    organizationId: null,
    revoked: false,
  };
  const host = vi.fn(async () => ({ ok: true }));
  const request = vi.fn(async () => ({ devices: [valid] }));
  account.enrollmentRequest = request;
  await expect(browserEnrollment(account, { ...input, confirmed: false }, host)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  await expect(browserEnrollment(account, input, host)).resolves.toEqual({ ok: true });
  expect(request).toHaveBeenCalledWith(issuer, 'me', '/api/auth/devices');
  for (const change of [
    { revoked: true },
    { trust: 'org-admin' },
    { trust: 'recovered' },
    { publicKey: 'other' },
    { deviceId: 'other' },
    { organizationId: 'org' },
  ]) {
    account.enrollmentRequest = async () => ({ devices: [{ ...valid, ...change }] });
    await expect(browserEnrollment(account, input, host)).rejects.toThrow();
  }
  expect(host).toHaveBeenCalledTimes(1);
  await account.close();
});
