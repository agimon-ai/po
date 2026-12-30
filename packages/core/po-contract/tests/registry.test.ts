import { describe, expect, it } from 'vitest';

import {
  isRegistryError,
  isRegistryRequest,
  isRegistryResponse,
  registryOperations,
  type RegistryOperation,
  type RegistryRequest,
  type RegistryResponse,
} from '../src/exports/registry';

const resource = { tool: 'po-logsink', resourceKey: 'collector' } as const;
const mutation = { ...resource, idempotencyKey: 'request' };
const secret = 'a'.repeat(43);
const lease = { leaseId: 'lease', generation: 1 };
const claim = { ...lease, claimToken: secret };
const lock = { ...mutation, lockToken: secret, fencingToken: 2 };
const session = { sessionId: 'session', workspaceId: 'workspace', name: 'name', generation: 1 };
const cases: { [O in RegistryOperation]: [RegistryRequest<O>, RegistryResponse<O>] } = {
  'browser/lookup': [
    { tool: 'browse-tool', resourceKey: 'browser:one' },
    { browser: { pid: 123, leaseId: 'lease', userDataDir: '/profile', mode: 'extension' } },
  ],
  'lease/lookup': [resource, { lease: { port: 1234, pid: 123, processLeaseId: 'process' } }],
  'port/claim': [
    { ...mutation, port: 1234, claimToken: secret },
    { ...lease, port: 1234, expiresAt: 45000 },
  ],
  'port/confirm': [{ ...mutation, ...claim, pid: 123 }, { confirmed: true }],
  'port/release': [{ ...mutation, ...claim }, { released: true }],
  'process/register': [{ ...mutation, pid: 123, leaseToken: secret, portClaim: claim }, lease],
  'process/status': [{ ...resource, leaseId: 'lease' }, { alive: false }],
  'process/release': [{ ...mutation, ...lease, leaseToken: secret }, { released: true }],
  'lock/acquire': [
    { ...mutation, lockToken: secret },
    { fencingToken: 2, expiresAt: 45000 },
  ],
  'lock/confirm': [{ ...lock, processLeaseId: 'process', leaseToken: secret }, { confirmed: true }],
  'lock/release': [lock, { released: true }],
  'session/list': [{}, { sessions: [session] }],
  'session/get': [{ sessionId: 'session' }, { session }],
  'session/close': [{ sessionId: 'session', generation: 1, idempotencyKey: 'close' }, { closed: true }],
};

describe('registry wire contracts', () => {
  for (const op of Object.keys(cases) as RegistryOperation[]) {
    it(op, () => {
      const [request, response] = cases[op];
      expect(registryOperations[op]).toMatchObject({ method: 'POST', path: '/api/registry/v1/' + op });
      expect(isRegistryRequest(op, request)).toBe(true);
      expect(isRegistryResponse(op, response)).toBe(true);
      for (const key of ['ownerId', 'homeScope', 'authorityScope', 'signal', 'sql']) {
        expect(isRegistryRequest(op, { ...request, [key]: 'override' })).toBe(false);
      }
      for (const key of ['claimToken', 'leaseTokenHash', 'metadata']) {
        expect(isRegistryResponse(op, { ...response, [key]: secret })).toBe(false);
      }
      if ('idempotencyKey' in request) {
        expect(isRegistryRequest(op, { ...request, idempotencyKey: '' })).toBe(false);
      }
    });
  }
  it('rejects invalid credentials, bounds and fences', () => {
    for (const port of [0, 1.5, 65536, '80'])
      expect(isRegistryRequest('port/claim', { ...mutation, port, claimToken: secret })).toBe(false);
    for (const fencingToken of [0, -1, Number.MAX_SAFE_INTEGER + 1])
      expect(isRegistryRequest('lock/release', { ...lock, fencingToken })).toBe(false);
    expect(isRegistryRequest('process/register', { ...mutation, pid: 0, leaseToken: secret })).toBe(false);
    expect(isRegistryRequest('port/release', { ...mutation, ...claim, claimToken: 'weak' })).toBe(false);
    expect(isRegistryRequest('lease/lookup', { ...resource, tool: 'unknown' })).toBe(false);
    expect(isRegistryRequest('lease/lookup', { ...resource, resourceKey: 'x'.repeat(257) })).toBe(false);
    expect(isRegistryResponse('session/list', { sessions: Array(101).fill(session) })).toBe(false);
    expect(isRegistryResponse('session/get', { session: { ...session, recovery: secret } })).toBe(false);
  });
  it('validates bounded structured errors separately from success', () => {
    const error = { code: 'PO_OS_CAPABILITY_UNAVAILABLE', message: 'Unsupported probe' };
    expect(isRegistryError(error)).toBe(true);
    expect(isRegistryResponse('lease/lookup', error)).toBe(false);
    expect(isRegistryError({ ...error, code: 'UNKNOWN' })).toBe(false);
    expect(isRegistryError({ ...error, stack: secret })).toBe(false);
    expect(isRegistryError({ ...error, message: 'x'.repeat(1025) })).toBe(false);
  });
});
