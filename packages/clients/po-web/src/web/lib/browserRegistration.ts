import type { DeviceApprovalStatus, IdentityDeviceStatus } from '@agimon-ai/po-core/native';
import {
  acceptDeviceApproval,
  claimPairedHub,
  createAccountTrust,
  type AccountKeyPort,
} from '@agimon-ai/po-identity/account';
import type { PoBrowserAccountClient, PoBrowserAccountOwner as Owner } from '@agimon-ai/po-web-dashboard';

const encode = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
interface Saved {
  pair: CryptoKeyPair;
  deviceId: string;
}
async function localKey(alias: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('po.browser.account', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    const candidate = {
      pair: await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']),
      deviceId: crypto.randomUUID(),
    };
    return await new Promise<Saved>((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      const store = tx.objectStore('keys');
      const read = store.get(alias);
      read.onsuccess = () => {
        if (!read.result) store.add(candidate, alias);
      };
      tx.oncomplete = () => resolve(read.result ?? candidate);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
async function broker(action = '', body?: object) {
  const response = await fetch('/api/cloud/account' + action, {
    cache: 'no-store',
    redirect: 'error',
    ...(body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!response.ok) throw new Error('Local account unavailable.');
  return response.json();
}
async function browserContext(owner: Owner) {
  const { issuer, subject } = owner;
  const alias = JSON.stringify([issuer, subject]);
  const { pair, deviceId } = await localKey(alias);
  const publicKey = encode(await crypto.subtle.exportKey('spki', pair.publicKey));
  const record = { issuer, subject, alias, deviceId, publicKey, assurance: 'software' as const };
  const unsupported = async () => {
    throw new Error('Key changes are unavailable during registration.');
  };
  const keys: AccountKeyPort = {
    generateKey: unsupported,
    deleteKey: unsupported,
    getPublicKey: async () => record,
    sign: async (name, bytes) => {
      if (name !== alias || pair.privateKey.extractable) throw new Error('Invalid key');
      return encode(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new Uint8Array(bytes)),
      );
    },
  };
  const trust = createAccountTrust(keys, { read: async () => record, write: unsupported, remove: unsupported });
  const send = (path: string, body?: object) =>
    broker('/enrollment', { issuer, subject, deviceId, publicKey, confirmed: true, path, body });
  const status: IdentityDeviceStatus = await send('/api/auth/devices');
  return { send, status, deviceId, keys, record, trust };
}
async function reviewBrowser(owner: Owner, code: string) {
  const { send, status, deviceId, record, trust } = await browserContext(owner);
  const held = status.devices.find(
    (d) =>
      d.deviceId === deviceId &&
      d.publicKey === record.publicKey &&
      !d.revoked &&
      (d.trust === 'approved' || d.trust === 'tofu'),
  );
  if (!held) throw new Error('Trusted browser required.');
  const review: DeviceApprovalStatus = await send('/api/auth/devices/approval?code=' + encodeURIComponent(code));
  if (review.status !== 'pending' || review.expiresAt <= Date.now()) throw new Error('Current request required.');
  return {
    review,
    approve: async () => {
      const issuedAt = Date.now();
      if (issuedAt >= review.expiresAt) throw new Error('Expired request.');
      const approval = await trust.approve(
        { ...record, trust: held.trust },
        {
          issuer: record.issuer,
          subject: record.subject,
          newDeviceKey: review.publicKey,
          newDeviceKeyId: review.deviceId,
          approverDeviceKeyId: deviceId,
          networkId: review.org,
          issuedAt,
          expiresAt: Math.min(issuedAt + 60000, review.expiresAt),
        },
      );
      await send('/api/auth/devices/approval', { code, approval });
    },
  };
}
async function registerBrowser(owner: Owner, code?: string) {
  const { send, status, deviceId, keys, record, trust } = await browserContext(owner);
  const options = { enrollment: true, name: 'Po Web', model: 'Browser' };
  if (!status.devices.some((d) => d.deviceId === deviceId)) {
    if (status.hasEnrolled) {
      if (!code)
        return {
          code: (
            await send('/api/auth/devices/approval/request', {
              proof: await trust.proof(record, 'approval-request', options),
            })
          ).code as string,
        };
      const result: DeviceApprovalStatus = await send('/api/auth/devices/approval?code=' + encodeURIComponent(code));
      if (result.status === 'pending' && result.expiresAt > Date.now()) return { code };
      const approval = result.approval;
      const signer = status.devices.find(
        (d) =>
          d.deviceId === approval?.payload.approverDeviceKeyId &&
          !d.revoked &&
          (d.trust === 'approved' || d.trust === 'tofu'),
      );
      if (
        !approval ||
        !signer ||
        result.status !== 'approved' ||
        result.expiresAt <= Date.now() ||
        !(await acceptDeviceApproval({
          record,
          approval,
          pinnedApprover: { deviceId: signer.deviceId, publicKey: signer.publicKey, person: record },
          networkId: result.org,
          now: Date.now(),
        }))
      )
        throw new Error('Approval required.');
      await send('/api/auth/devices/enroll', {
        ...(await trust.proof(record, 'enroll', { ...options, org: result.org })),
        approval,
      });
    } else {
      const enrolled = await send('/api/auth/devices/enroll', await trust.proof(record, 'enroll', options));
      if (enrolled.recoveryCode) return { recovery: String(enrolled.recoveryCode) };
    }
  }
  const { host, pairing } = await send('/api/remote/browser-start');
  const linked = await claimPairedHub(
    {
      keys,
      now: Date.now,
      hub: send,
      post: (path, body) => send(path === '/hubs/claim' ? '/api/auth' + path : path, body),
    },
    record,
    host,
    pairing,
  );
  if (!linked) throw new Error('Owner required.');
  return { linked: true };
}

/** Lent to the dashboard, which must not depend on po-identity itself. */
export const browserAccountClient: PoBrowserAccountClient = {
  read: () => broker(),
  signIn: () => broker('/sign-in', {}),
  register: registerBrowser,
  review: reviewBrowser,
};
