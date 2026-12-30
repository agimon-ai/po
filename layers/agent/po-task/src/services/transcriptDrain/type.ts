import type { EntryMetadata } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Effect } from 'effect';

import type { TaskStore } from '../taskStore';

export interface TranscriptDrainInput {
  readonly invocation: Effect.Success<typeof PoInvocation>;
  readonly store: Pick<TaskStore, 'peekTranscript' | 'ackTranscript' | 'transcriptCount'>;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly append?: (
    type: string,
    data: { content: string },
    requestId: string,
    conversationId?: string,
    options?: { metadata?: EntryMetadata },
  ) => Promise<string>;
  readonly report: (status: {
    stage: 'read' | 'owner' | 'unsupported' | 'append' | 'ack';
    count: number;
    ageMs: number;
    failures: number;
    stalled: boolean;
    failureKind: 'timeout' | 'error' | 'rejection';
  }) => void;
}
