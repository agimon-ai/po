import type { PoHeadlessClient } from '../../exports/headless';
import type { PoNotificationRequest } from '../../schemas/notification';

export interface HeadlessClientOptions {
  emitFrame(frame: Record<string, unknown>): void;
  appendCustomEntry(type: string, data: unknown): Promise<void>;
}

export interface HeadlessClientBridge {
  readonly client: PoHeadlessClient;
  takeNotificationLocalization(ref: NonNullable<PoNotificationRequest['ref']>): PoNotificationRequest['localization'];
  receive(frame: Record<string, unknown>): boolean;
  replay(listener: (frame: Record<string, unknown>) => void): void;
  dispose(): void;
}

export interface PendingClientRequest {
  feedback(): ReturnType<NonNullable<PoHeadlessClient['pendingFeedback']>>;
  approval(): ReturnType<NonNullable<PoHeadlessClient['pendingApproval']>>;
  isStarted(): boolean;
  start(): void;
  replay(listener: (frame: Record<string, unknown>) => void): void;
  respond(frame: Record<string, unknown>): void;
  close(): void;
}
