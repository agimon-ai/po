import { expect, it } from 'vitest';

import { connectRefusal, connectStages } from '../../src/web/lib/connectStages';

it('separates host readiness, unsupported Home and session attachment by topology', () => {
  expect(connectStages.local.host).toEqual(['hub', 'summaries']);
  expect(connectStages.paired.host).toContain('preface');
  expect(connectStages.paired.session).toEqual(['attach', 'protocol-bind']);
  expect(connectStages.cloud).toEqual({ host: ['directory'], home: 'skipped', session: ['protocol-bind'] });
});

it('does not promote a compatible device-list refusal to loss of authority', () => {
  expect(connectRefusal('paired/client-devices', 403)).toBe('compatible');
  expect(connectRefusal('paired/client-devices', 401)).toBe('reauthenticate');
  expect(connectRefusal('paired/hub', 403)).toBe('denied');
  expect(connectRefusal('cloud/session', 403)).toBe('denied');
  expect(connectRefusal('cloud/session', 401)).toBe('reauthenticate');
  expect(connectRefusal('cloud/session', 404)).toBe('denied');
  expect(connectRefusal('paired/client-devices', 404)).toBeUndefined();
});
