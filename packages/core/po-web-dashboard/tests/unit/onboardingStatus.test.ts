import type { OnboardingContext } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import { checkOnboarding } from '../../src/web/features/plugins/onboardingStatus';

const context: OnboardingContext = {
  pluginId: 'image-gen',
  scope: { scope: 'host' },
  request: async () => new Response('{}'),
  requestWithStepUp: async () => new Response('{}'),
  isSignedIn: async () => false,
};

describe('checkOnboarding', () => {
  it('passes the plugin answer through', async () => {
    await expect(
      checkOnboarding({ status: async () => ({ state: 'ready', detail: 'Signed in.' }) }, context),
    ).resolves.toEqual({
      state: 'ready',
      detail: 'Signed in.',
    });
    await expect(checkOnboarding({ status: async () => ({ state: 'needs-setup' }) }, context)).resolves.toEqual({
      state: 'needs-setup',
    });
  });

  it('never reads ready from a throw, a rejection, a stall or a malformed answer', async () => {
    const throwing = () => {
      throw new Error('boom');
    };
    await expect(checkOnboarding({ status: throwing }, context)).resolves.toEqual({ state: 'failed', detail: 'boom' });
    await expect(checkOnboarding({ status: () => Promise.reject(new Error('offline')) }, context)).resolves.toEqual({
      state: 'failed',
      detail: 'offline',
    });
    await expect(checkOnboarding({ status: () => new Promise(() => undefined) }, context, 5)).resolves.toEqual({
      state: 'failed',
      detail: 'The check took too long.',
    });
    await expect(checkOnboarding({ status: async () => ({ state: 'done' }) as never }, context)).resolves.toMatchObject(
      { state: 'failed' },
    );
  });
});
