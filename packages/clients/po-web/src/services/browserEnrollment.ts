import type { BrowserAccount } from '../types/browserAccount';

/** Only the standalone presentation broker can attest to the signed-in account. */
export async function browserEnrollment(
  account: BrowserAccount,
  input: unknown,
  host: (payload: object) => Promise<unknown>,
) {
  const { issuer, subject, path, body, deviceId, publicKey, confirmed } = input as Record<string, unknown>;
  if (
    typeof issuer !== 'string' ||
    typeof subject !== 'string' ||
    typeof path !== 'string' ||
    !subject ||
    new URL(issuer).origin !== issuer ||
    !issuer.startsWith('https://') ||
    !account.enrollmentRequest
  )
    throw new Error('Account required.');
  const request = account.enrollmentRequest.bind(account, issuer, subject);
  if (!path.startsWith('/api/remote/')) return request(path, body);
  if (confirmed !== true || typeof deviceId !== 'string' || !deviceId || typeof publicKey !== 'string' || !publicKey)
    throw new Error('Owner confirmation required.');
  const status = (await request('/api/auth/devices')) as { devices: Record<string, unknown>[] };
  const device = status.devices.find((d) => d.deviceId === deviceId);
  if (
    !device ||
    device.publicKey !== publicKey ||
    device.revoked !== false ||
    device.organizationId !== null ||
    !['approved', 'tofu'].includes(String(device.trust)) ||
    device.assurance !== 'software'
  )
    throw new Error('Approved browser key required.');
  return host({ issuer, subject, path, body, deviceId, publicKey, confirmed });
}
