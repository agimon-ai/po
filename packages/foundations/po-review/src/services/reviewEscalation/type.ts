import type { ReviewView } from '@agimon-ai/po-core/review';

import type { ReviewActivity } from '../reviewActivity/type';
import type { ReviewRoundsLedger } from '../reviewRounds/type';

export interface ReviewNotice {
  readonly title: string;
  readonly body: string;
  readonly level: 'warning';
  readonly attention: true;
  readonly ref: { readonly kind: string; readonly id: string };
  readonly localization?: {
    readonly title?: { readonly key: string; readonly fallback: string; readonly vars?: Record<string, string> };
    readonly body?: { readonly key: string; readonly fallback: string; readonly vars?: Record<string, string> };
  };
}

export interface GuidanceMessage {
  readonly type: string;
  readonly text: string;
  readonly display: true;
  readonly details: { readonly notice: string; readonly escalationId: string };
}

export interface ReviewEscalationOptions {
  readonly activity: ReviewActivity;
  readonly ledger: () => ReviewRoundsLedger;
  readonly notify?: (notice: ReviewNotice) => Promise<void>;
  readonly publishAsks?: (count: number, source: string) => void;
  /** Queue a custom message for Po as a follow-up; never written in the person's name. */
  readonly admitMessage?: (message: GuidanceMessage, dedupeKey: string) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export type ReviewActionResult =
  | { readonly status: 200; readonly view: ReviewView }
  | { readonly status: 400 | 404 | 409 | 503; readonly error: string; readonly view?: ReviewView };

export interface ReviewEscalationService {
  /** Republish asks and send one notice for every new batch. Call on every view and at session start. */
  sync(view: ReviewView): Promise<void>;
  guidance(input: unknown): Promise<ReviewActionResult>;
  accept(input: unknown): Promise<ReviewActionResult>;
  undoAccept(input: unknown): Promise<ReviewActionResult>;
  request(input: unknown): Promise<ReviewActionResult>;
  /** message_end saw our guidance entry: mark it admitted. */
  admitted(escalationId: string): Promise<void>;
  dispose(): void;
}
