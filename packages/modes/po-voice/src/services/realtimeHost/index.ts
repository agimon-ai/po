import type { RealtimeControl, RealtimeHostSnapshot } from '../../types/realtime';

export interface RealtimeHost {
  start(activationId: string, instructions: string, signal: AbortSignal): Promise<void>;
  poll(activationId: string, after: number, signal: AbortSignal): Promise<RealtimeHostSnapshot>;
  /** Calls `listener` once when something after `cursor` arrives, or at once when it already has. Returns how to stop. */
  onEvent?(activationId: string, cursor: number, listener: () => void): () => void;
  send(activationId: string, messages: string[], signal: AbortSignal): Promise<void>;
  control(activationId: string, action: RealtimeControl, signal: AbortSignal): Promise<void>;
  stop(activationId: string): Promise<void>;
}

/** Uses the host-owned typed service directly. Browser signaling stays behind that host. */
export function realtimeHostConnection(host?: RealtimeHost): RealtimeHost | undefined {
  return host;
}
