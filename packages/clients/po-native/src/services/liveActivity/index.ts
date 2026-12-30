import type { HostRuntimeState } from '../../app/hostRuntimes';

/** Android and web never load ActivityKit, Expo Widgets or SwiftUI. */
export function useSessionActivity(_sessionId: string | null, _hosts: readonly HostRuntimeState[], _ready: boolean) {
  return { stopHost: async (_hostId: string): Promise<void> => {} };
}
