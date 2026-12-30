import type { NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import {
  filterHostPeerSessions,
  resolveNativeSessionGroupHost,
  sessionGroupOptions,
} from '../src/components/sessionGroups';

const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';
const noop = () => undefined;

describe('resolveNativeSessionGroupHost and sessionGroupOptions', () => {
  const presentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts: [
      { id: HOST_A, label: 'Studio Mac', status: 'connected', onRetry: noop },
      { id: HOST_B, label: 'Travel Mac', status: 'disconnected', onRetry: noop },
    ],
    hostForId: {
      [`${HOST_A}/s1`]: HOST_A,
      [`${HOST_A}/s2`]: HOST_A,
      [`${HOST_B}/s1`]: HOST_B,
    },
  };

  it('resolves connected vs offline hosts and returns unknown for unmapped sessions in multi-host mode', () => {
    expect(resolveNativeSessionGroupHost(`${HOST_A}/s1`, presentation)).toEqual({
      kind: 'resolved',
      hostId: HOST_A,
      hostLabel: 'Studio Mac',
      connected: true,
      status: 'connected',
    });
    expect(resolveNativeSessionGroupHost(`${HOST_B}/s1`, presentation)).toEqual({
      kind: 'resolved',
      hostId: HOST_B,
      hostLabel: 'Travel Mac',
      connected: false,
      status: 'disconnected',
    });
    // Unmapped unqualified session in multi-host mode must NEVER compare undefined === undefined.
    expect(resolveNativeSessionGroupHost('unmapped-1', presentation)).toEqual({ kind: 'unknown' });
    // Standalone single-computer mode allows unqualified IDs, rejects qualified IDs without hostPresentation.
    expect(resolveNativeSessionGroupHost('local-1', undefined)).toEqual({ kind: 'single' });
    expect(resolveNativeSessionGroupHost(`${HOST_A}/s1`, undefined)).toEqual({ kind: 'unknown' });
  });

  it('scopes group options strictly to the owning host and normalizes NFC names', () => {
    const sessions = [
      railSession({ id: `${HOST_A}/s1`, name: 'Alpha', groups: ['caf\u00e9', 'review'] }),
      railSession({ id: `${HOST_A}/s2`, name: 'Beta', groups: ['cafe\u0301'] }),
      railSession({ id: `${HOST_B}/s1`, name: 'Gamma', groups: ['review', 'travel-only'] }),
      railSession({ id: 'unmapped-1', name: 'Orphan', groups: ['orphan-group'] }),
      railSession({ id: 'unmapped-2', name: 'Other Orphan', groups: ['other-orphan'] }),
    ];

    const hostAOwner = resolveNativeSessionGroupHost(`${HOST_A}/s1`, presentation);
    const hostASessions = filterHostPeerSessions(sessions, sessions[0]!, hostAOwner, presentation);
    const hostAOptions = sessionGroupOptions(hostASessions, `${HOST_A}/s1`);
    expect(hostAOptions.map((o) => o.name)).toEqual(['caf\u00e9', 'review']);
    // NFC normalization merges café + cafe\u0301 into one option with both Studio Mac members.
    expect(hostAOptions.find((o) => o.name === 'caf\u00e9')?.members).toEqual(['Beta']);
    expect(hostAOptions.find((o) => o.name === 'caf\u00e9')?.totalMembers).toBe(2);
    // Travel Mac's Gamma is excluded from Studio Mac's review group.
    expect(hostAOptions.find((o) => o.name === 'review')?.members).toEqual([]);

    // Unknown owner sees ONLY itself, never another unmapped session's groups.
    const unknownOwner = resolveNativeSessionGroupHost('unmapped-1', presentation);
    const orphanSessions = filterHostPeerSessions(sessions, sessions[3]!, unknownOwner, presentation);
    const orphanOptions = sessionGroupOptions(orphanSessions, 'unmapped-1');
    expect(orphanOptions.map((o) => o.name)).toEqual(['orphan-group']);
  });
});
