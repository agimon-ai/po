import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  SessionRecoveryCheckResponseSchema,
  SessionRecoveryRequestSchema,
} from '../../../../../src/exports/apiContracts';
import {
  parsePoSessionRecoveryCheckResult,
  parsePoSessionRecoveryRequest,
  parsePoSessionReviveOptions,
  type PoHubChannel,
} from '../../../../../src/exports/hubChannel';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';

function startHostChannel(reviveSession: NonNullable<Parameters<typeof createHeadlessHub>[0]['reviveSession']>) {
  const dormant = [{ sessionId: 'dormant', name: 'Dormant', workspaceId: 'w' }];
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn() } as never,
    dormantSessions: () => dormant,
    reviveSession,
  });
  let hostApi: Parameters<PoHubChannel['start']>[0] | undefined;
  hub.registerChannel(
    {
      frameType: 'recovery-test',
      receive: vi.fn(),
      start(api) {
        hostApi = api;
        return { payloadFor: () => ({}), close: vi.fn() };
      },
    },
    { scope: 'host' },
  );
  return { hub, sessionService: hostApi!.sessionService! };
}

describe('session recovery transport contract', () => {
  it('validates recovery request payloads strictly across TypeBox and runtime parsers', () => {
    const apply = {
      action: 'apply' as const,
      changes: [{ kind: 'model' as const, missing: 'old/model', replacement: 'new/model' }],
    };
    const clear = {
      action: 'apply' as const,
      changes: [{ kind: 'profile' as const, missing: 'gone', replacement: null }],
    };

    expect(Value.Check(SessionRecoveryRequestSchema, { action: 'check' })).toBe(true);
    expect(parsePoSessionRecoveryRequest({ action: 'check' })).toEqual({ action: 'check' });
    expect(Value.Check(SessionRecoveryRequestSchema, apply)).toBe(true);
    expect(parsePoSessionRecoveryRequest(apply)).toEqual(apply);
    expect(Value.Check(SessionRecoveryRequestSchema, clear)).toBe(true);
    expect(parsePoSessionRecoveryRequest(clear)).toEqual(clear);

    const invalidPayloads = [
      { action: 'check', extra: true },
      { action: 'check', changes: [] },
      { action: 'apply', changes: [] },
      { action: 'apply' },
      { action: 'apply', changes: 'nope' },
      { action: 'apply', changes: [{ kind: 'bogus', missing: 'x', replacement: null }] },
      { action: 'apply', changes: [{ kind: 'model', missing: '   ', replacement: null }] },
      { action: 'apply', changes: [{ kind: 'model', missing: 'x', replacement: '' }] },
      { action: 'apply', changes: [{ kind: 'model', missing: 'x', replacement: null, extra: 1 }] },
      { action: 'revive' },
    ];
    for (const payload of invalidPayloads) {
      expect(Value.Check(SessionRecoveryRequestSchema, payload)).toBe(false);
      expect(parsePoSessionRecoveryRequest(payload)).toBeUndefined();
    }

    expect(parsePoSessionReviveOptions({ automatic: true, recovery: { action: 'check' } })).toBeUndefined();
    expect(parsePoSessionReviveOptions({ automatic: true, recovery: apply })).toBeUndefined();
    expect(parsePoSessionReviveOptions({ automatic: false })).toBeUndefined();
    expect(parsePoSessionReviveOptions({ automatic: true })).toEqual({ automatic: true });
    expect(parsePoSessionReviveOptions({ recovery: { action: 'check' } })).toEqual({
      recovery: { action: 'check' },
    });

    const checkResult = {
      blockers: [{ kind: 'preset' as const, missing: 'old', choices: ['default'], allowNone: false }],
    };
    expect(Value.Check(SessionRecoveryCheckResponseSchema, checkResult)).toBe(true);
    expect(parsePoSessionRecoveryCheckResult(checkResult)).toEqual(checkResult);
    expect(parsePoSessionRecoveryCheckResult('revived')).toBeUndefined();
    expect(parsePoSessionRecoveryCheckResult(undefined)).toBeUndefined();
    expect(
      parsePoSessionRecoveryCheckResult({ blockers: [{ kind: 'preset', missing: '', choices: [], allowNone: true }] }),
    ).toBeUndefined();
  });

  it('never forwards recovery to a channel host that could interpret a check as a wake', async () => {
    const reviveSession = vi.fn(async () => 'revived' as const);
    const { hub, sessionService } = startHostChannel(reviveSession);
    const changes = [{ kind: 'profile' as const, missing: 'deleted', replacement: null }];
    await expect(sessionService.revive?.('dormant', { recovery: { action: 'check' } })).rejects.toThrow(
      'Use the session recovery endpoint.',
    );
    await expect(sessionService.revive?.('dormant', { recovery: { action: 'apply', changes } })).rejects.toThrow(
      'Use the session recovery endpoint.',
    );
    expect(reviveSession).not.toHaveBeenCalled();
    await expect(sessionService.revive?.('dormant', { automatic: true })).resolves.toBe('revived');
    await hub.close();
  });
});
