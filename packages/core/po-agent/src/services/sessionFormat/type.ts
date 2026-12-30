import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { Message, Usage } from '@earendil-works/pi-ai';

import type { EntryMetadata } from '../session/metadata';

export type PoAgentMessage =
  | Message
  | {
      role: 'bashExecution';
      command: string;
      output: string;
      exitCode: number | undefined;
      cancelled: boolean;
      truncated: boolean;
      fullOutputPath?: string;
      fullOutputError?: string;
      timestamp: number;
      excludeFromContext?: boolean;
    }
  | {
      role: 'custom';
      customType: string;
      content: Extract<Message, { role: 'user' }>['content'];
      display: boolean;
      details?: unknown;
      timestamp: number;
    }
  | {
      role: 'branchSummary';
      summary: string;
      fromId: string | null;
      timestamp: number;
    }
  | {
      role: 'compactionSummary';
      summary: string;
      tokensBefore: number;
      timestamp: number;
    };

/** Only a committed input entry carrying this marker establishes participation. */
export interface HumanAuthor {
  readonly version: 1;
  readonly profileId: string;
  /** Admission's session, so copied fork ancestry cannot grant participant memory. */
  readonly sessionId: string;
}

export type PoSessionEntry = {
  id: string;
  parentId: string | null;
  timestamp: number;
  seq: number;
  /** Metadata of the durable entry this was projected from. */
  metadata?: EntryMetadata;
} & (
  | { type: 'message'; message: PoAgentMessage; humanAuthor?: HumanAuthor }
  | { type: 'custom'; customType: string; data?: JsonValue }
  | {
      type: 'compaction';
      summary: string;
      tokensBefore: number;
      retainedTail: PoAgentMessage[];
      /** The first entry kept verbatim, as the harness stored the cut. */
      firstKeptEntryId?: string;
      fromHook: boolean;
      /** True when projected from a durable record that does not store tokensBefore or provenance. */
      metadataUnknown?: boolean;
      details?: JsonValue;
      usage?: Usage;
    }
  | {
      type: 'branch_summary';
      summary: string;
      fromId?: string | null;
      fromHook: boolean;
      details?: JsonValue;
      usage?: Usage;
    }
);
