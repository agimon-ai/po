import { describe, expect, it } from 'vitest';

import { AutonomousTurnIdentityFactory } from '../src/services/autonomousTurn';
import type { IClock } from '../src/types';

describe('autonomous voice identity freshness', () => {
  const clock: IClock = {
    now: () => 0,
    setTimeout: () => ({}) as never,
    setInterval: () => ({}) as never,
    clear: () => undefined,
  };

  it('includes the injected nonce in every fresh identity', async () => {
    const factory = new AutonomousTurnIdentityFactory(clock, () => 'reload-nonce');
    const sessionId = factory.createSession();
    const turn = factory.createTurn(sessionId);
    expect(sessionId).toContain('reload-nonce');
    expect(turn.captureId).toContain('reload-nonce');
    expect(turn.turnId).toContain('reload-nonce');
  });

  it('rejects an empty injected nonce', async () => {
    expect(() => new AutonomousTurnIdentityFactory(clock, () => '  ')).toThrow('nonce');
  });
});
