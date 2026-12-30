import { defineHostStore, type WebPluginRuntime } from '@agimon-ai/po-core/native';

import { deliverToSession } from './sendToSessionDelivery';

/**
 * The phone's started runtimes, one per computer, for the send-to-session panel.
 *
 * DESIGN PATTERNS:
 * - The native twin of sendToSessionRequest.ts: a native plugin may import
 *   po-core/native only. The phone has no menu-to-overlay handoff, so only the
 *   runtime list and the send live here.
 */

const runtimes = defineHostStore<readonly WebPluginRuntime[]>([]);

export function startSendToSessionRuntime(runtime: WebPluginRuntime): () => void {
  runtimes.update((current) => [...current, runtime]);
  return () => runtimes.update((current) => current.filter((entry) => entry !== runtime));
}

/** Steers `text` into session `to`. Resolves to the reason shown when it was refused, or undefined once delivered. */
export function sendToSession(input: { from: string; to: string; text: string }): Promise<string | undefined> {
  return deliverToSession(runtimes.store.state, input);
}
