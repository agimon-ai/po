import { defineHostStore, type WebPluginRuntime } from '@agimon-ai/po-core/web';

import { deliverToSession } from './sendToSessionDelivery';

/**
 * Package-local handoff from the composer's '+' row to the dialog that sends,
 * plus the page runtime the dialog calls the server through.
 *
 * DESIGN PATTERNS:
 * - The menu row unmounts the moment the menu closes, so it publishes one
 *   short-lived request carrying the draft it took; the overlay owns the dialog.
 * - The lifecycle keeps each started runtime here, because slot props carry no
 *   server method call. sendToSessionDelivery picks the one that owns the send.
 * - sendToSessionRequest.native.ts is the phone's copy of the runtime list; it
 *   imports po-core/native, which a native plugin may load and this file may not.
 *
 * AVOID:
 * - Persisting the taken draft. Cancel hands it back to the composer instead.
 */

/** One ask to send; `text` is the draft the row took, possibly empty. */
export interface SendToSessionRequest {
  text: string;
}

const request = defineHostStore<SendToSessionRequest | undefined>(undefined);
const runtimes = defineHostStore<readonly WebPluginRuntime[]>([]);

export function startSendToSessionRuntime(runtime: WebPluginRuntime): () => void {
  runtimes.update((current) => [...current, runtime]);
  return () => runtimes.update((current) => current.filter((entry) => entry !== runtime));
}

export function requestSendToSession(text: string): void {
  request.update(() => ({ text }));
}

export function subscribeSendToSessionRequest(listener: (request: SendToSessionRequest) => void): () => void {
  const deliver = (): void => {
    const next = request.store.state;
    if (!next) return;
    request.reset();
    listener(next);
  };
  const subscription = request.store.subscribe(deliver);
  deliver();
  return () => subscription.unsubscribe();
}

/** Steers `text` into session `to`. Resolves to the reason shown when it was refused, or undefined once delivered. */
export function sendToSession(input: { from: string; to: string; text: string }): Promise<string | undefined> {
  return deliverToSession(runtimes.store.state, input);
}
