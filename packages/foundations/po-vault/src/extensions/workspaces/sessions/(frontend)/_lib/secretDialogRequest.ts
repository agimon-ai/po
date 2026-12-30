import { defineHostStore } from '@agimon-ai/po-core/web';

/**
 * Hands "open the secret picker" from the composer menu entry to the overlay that owns the dialog.
 *
 * DESIGN PATTERNS:
 * - The menu entry unmounts the moment the menu closes, so it publishes one short-lived request
 *   instead of holding dialog state, as po-prompt's library does.
 */

const secretDialogRequest = defineHostStore<true | undefined>(undefined);

export function requestSecretDialogOpen(): void {
  secretDialogRequest.update(() => true);
}

export function subscribeSecretDialogRequest(listener: () => void): () => void {
  const deliver = (): void => {
    if (!secretDialogRequest.store.state) return;
    secretDialogRequest.reset();
    listener();
  };
  const subscription = secretDialogRequest.store.subscribe(deliver);
  deliver();
  return () => subscription.unsubscribe();
}
