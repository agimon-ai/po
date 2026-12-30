import { defineNativePlugin } from '@agimon-ai/po-core/native';
import {
  HOST_SLOTS,
  installSessionWebPlugins,
  resetWebPlugins,
  slotFills,
  subscribeActivitySources,
  webPluginRegistryRevision,
} from '@agimon-ai/po-web-dashboard/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('ActivitySheet bare-fill reactivity', () => {
  afterEach(() => {
    resetWebPlugins();
  });

  it('notifies subscribeActivitySources and exposes renderable bare fills when a bare-fill-only plugin installs', () => {
    const sessionId = 's-bare-reactivity';
    resetWebPlugins();
    const initialRevision = webPluginRegistryRevision();
    const listener = vi.fn();
    const unsubscribe = subscribeActivitySources(listener, sessionId);

    try {
      expect(slotFills(HOST_SLOTS.activity, sessionId)).toHaveLength(0);
      expect(slotFills(HOST_SLOTS.activityPromo, sessionId)).toHaveLength(0);

      const VoiceRow = () => null;
      const PromoBanner = () => null;
      installSessionWebPlugins(sessionId, [
        defineNativePlugin({
          id: 'bare-fill-only',
          fills: [
            { slot: HOST_SLOTS.activity, id: 'voice-row', component: VoiceRow },
            { slot: HOST_SLOTS.activityPromo, id: 'promo-banner', component: PromoBanner },
          ],
        }),
      ]);

      expect(listener).toHaveBeenCalled();
      expect(webPluginRegistryRevision()).toBeGreaterThan(initialRevision);
      expect(slotFills(HOST_SLOTS.activity, sessionId).some((fill) => fill.component === VoiceRow)).toBe(true);
      expect(slotFills(HOST_SLOTS.activityPromo, sessionId).some((fill) => fill.component === PromoBanner)).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});
