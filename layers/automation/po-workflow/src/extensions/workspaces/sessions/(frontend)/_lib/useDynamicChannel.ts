import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect } from 'react';
/**
 * Keeps the dynamic workflow runs of workflow step sessions current. Each step session publishes
 * them on its own channel, so the caller holds those sessions' channels while it shows them.
 */
export function useDynamicChannel(
  channel: { channel: string; parse: (payload: unknown) => unknown; apply: (id: string, value: unknown) => void },
  holdSessionChannels: WebPluginSlotProps['holdSessionChannels'],
  stepSessionIds: readonly string[],
): void {
  const key = JSON.stringify([...new Set(stepSessionIds)]);
  useEffect(() => {
    if (holdSessionChannels === undefined || key === '[]') return;
    const releases = (JSON.parse(key) as string[]).map((stepSessionId) =>
      holdSessionChannels(stepSessionId, (frame) => {
        if (frame.type !== channel.channel) return;
        const snapshot = channel.parse(frame.payload);
        if (snapshot !== null) channel.apply(stepSessionId, snapshot);
      }),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [holdSessionChannels, key, channel]);
}
