import { sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import { describe, expect, it } from 'vitest';

import {
  indexLiveSessionKeys,
  resolveActiveSessionQuickFilter,
  resolveSessionKey,
  sessionTelemetryKey,
  stripHostPrefix,
} from '../src/types/sessionKey';

describe('sessionKey client-only FNV-1a matcher', () => {
  it('matches sanitizeTelemetryAttributes for normal, empty, and overlength session IDs', () => {
    for (const id of ['session-alpha', '4afaac79-8f17-4774-8a9d-e4298d356b41', 'a'.repeat(128)]) {
      const sanitized = sanitizeTelemetryAttributes({ 'po.session.id': id });
      expect(sessionTelemetryKey(id)).toBe(sanitized['po.session.id']);
    }

    for (const invalid of ['', 'x'.repeat(129)]) {
      const sanitized = sanitizeTelemetryAttributes({ 'po.session.id': invalid });
      expect(sanitized['po.session.id']).toBeUndefined();
      expect(sessionTelemetryKey(invalid)).toBeUndefined();
    }
  });

  it('strips only a validated leading UUID host prefix before hashing', () => {
    const hostUuid = '12345678-1234-4234-8234-1234567890ab';
    expect(stripHostPrefix(`${hostUuid}:local-session-1`)).toBe('local-session-1');
    expect(sessionTelemetryKey(`${hostUuid}:local-session-1`)).toBe(sessionTelemetryKey('local-session-1'));

    // Non-UUID colon prefix is preserved verbatim
    expect(stripHostPrefix('not-a-uuid:local-session-1')).toBe('not-a-uuid:local-session-1');
  });

  it('reports unique matches, omits names on hash collisions, and marks unmatched keys', () => {
    const keyAlpha = sessionTelemetryKey('alpha-session')!;
    const index = indexLiveSessionKeys([
      { id: 'alpha-session', name: 'Build fix', workspace: 'po-studio', status: 'idle' },
      // Two identical local IDs across different host prefixes simulate a 32-bit key collision
      { id: '11111111-1111-4111-8111-111111111111:dup-session', name: 'First dup' },
      { id: '22222222-2222-4222-8222-222222222222:dup-session', name: 'Second dup' },
    ]);

    expect(resolveSessionKey(keyAlpha, index)).toEqual({
      kind: 'match',
      key: keyAlpha,
      session: { id: 'alpha-session', name: 'Build fix', workspace: 'po-studio', status: 'idle' },
    });

    const dupKey = sessionTelemetryKey('dup-session')!;
    expect(resolveSessionKey(dupKey, index)).toEqual({ kind: 'collision', key: dupKey, count: 2 });
    expect(resolveSessionKey('id_deadbeef', index)).toEqual({ kind: 'unmatched', key: 'id_deadbeef' });

    // Quick-filter resolves ONLY for valid, host-matched, unambiguous active sessions
    expect(resolveActiveSessionQuickFilter('alpha-session', index)).toEqual({ key: keyAlpha, name: 'Build fix' });
    expect(resolveActiveSessionQuickFilter('dup-session', index)).toBeUndefined();
    expect(resolveActiveSessionQuickFilter('other-host-session', index)).toBeUndefined();
    expect(resolveActiveSessionQuickFilter('x'.repeat(129), index)).toBeUndefined();
  });
});
