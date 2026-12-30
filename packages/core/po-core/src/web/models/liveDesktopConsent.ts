import { defineSessionStore } from './sessionStore';

/** Computer Use owns the channel. Voice reads only the consent projection, never grant identity. */
interface LiveDesktopConsent {
  readonly owner?: true;
  readonly busy?: true;
  readonly liveEnabled?: true;
  readonly liveControl?: true;
  readonly vision?: { readonly provider: string; readonly model: string; readonly billingSource: string };
  readonly targets: readonly Record<string, unknown>[];
  readonly state: {
    readonly sessionId: string;
    readonly phase: string;
    readonly target?: Record<string, unknown>;
    readonly live?: { readonly retention: 'record' | 'ephemeral'; readonly control: boolean };
  };
}

// Deliver private replies only to mounted cards. Never retain them in session snapshots.
type Listener = (sessionId: string, approvalId: string, details: unknown) => void;
function privateReplies() {
  const listeners = new Set<Listener>();
  return {
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(sessionId: string, approvalId: string, details: unknown) {
      for (const listener of listeners) listener(sessionId, approvalId, details);
    },
  };
}
export const liveDesktopConsent = {
  privateReplies: privateReplies(),
  ...defineSessionStore<LiveDesktopConsent>({
    state: { sessionId: '', phase: 'inactive' },
    targets: [],
  }),
};
