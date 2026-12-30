/**
 * Proactive intelligence contributor for `@agimon-ai/po-task`.
 *
 * Verifies the task source session, audience, partition, and lane before
 * collection, enforces collector-compatible caps (8 signals, 8 KiB, 1,200
 * rendered chars), and emits safe deltas with explicit `removedIds`.
 */

import {
  defineIntelligenceContributor,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
} from '@agimon-ai/po-core/intelligence';

import type { TaskDocument } from '../../models/task';
import {
  parseNowMs,
  resolveAuthorizedAudience,
  TASK_INTELLIGENCE_CONTRIBUTOR_ID,
  TASK_INTELLIGENCE_NAMESPACE,
  throwIfAborted,
  type TaskIntelligenceSourceContext,
} from './authority';
import {
  buildBoundedBatch,
  buildEmptyBatch,
  countRenderedChars,
  createEmittedCursorCache,
  TASK_MAX_PAYLOAD_BYTES,
  TASK_MAX_RENDERED_CHARS,
  TASK_MAX_SIGNALS,
  utf8ByteLength,
} from './budget';
import { deriveTaskContributions } from './derive';

export {
  TASK_INTELLIGENCE_CONTRIBUTOR_ID,
  TASK_INTELLIGENCE_NAMESPACE,
  TASK_MAX_PAYLOAD_BYTES,
  TASK_MAX_RENDERED_CHARS,
  TASK_MAX_SIGNALS,
  countRenderedChars,
  utf8ByteLength,
  type TaskIntelligenceSourceContext,
};

const TASK_FAMILIES = ['signal', 'opportunity', 'suppression'] as const;

export interface TaskIntelligenceContributorOptions {
  /** Returns the current task document snapshot when the session is active. */
  readonly getDocument: () => TaskDocument | undefined;
  /**
   * Returns the host-verified source session, partition, and lane for the task
   * document. Returning undefined fails closed with an empty batch so private
   * tasks are never relabeled as organizational or leaked across partitions.
   */
  readonly getSourceContext: () => TaskIntelligenceSourceContext | undefined;
  /** Returns false once the session/root is inactive or disposed. */
  readonly isActive?: () => boolean;
  /** Optional tighter cap on emitted signals (always clamped to 1..8). */
  readonly maxItems?: number;
}

export function createTaskIntelligenceContributor(
  options: TaskIntelligenceContributorOptions,
): IntelligenceContributorDefinition<typeof TASK_FAMILIES> {
  const maxSignals = Math.max(1, Math.min(options.maxItems ?? TASK_MAX_SIGNALS, TASK_MAX_SIGNALS));
  const cursorCache = createEmittedCursorCache();

  return defineIntelligenceContributor({
    id: TASK_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Tasks',
    version: '1',
    description:
      'Active task graph state: ready tasks, failed/open blockers, downstream leverage, timeboxes, protected routine bindings, explicit objective links, and delegation counterevidence.',
    families: TASK_FAMILIES,
    supportsDelta: true,
    maxSignalCount: maxSignals,
    collect(context): IntelligenceDeltaBatch {
      throwIfAborted(context.signal);
      if (options.isActive && !options.isActive()) {
        const empty = buildEmptyBatch(context.authority, context.cursor, cursorCache);
        cursorCache.clear();
        return empty;
      }

      // Verify source session, partition, lane, and audience before reading tasks.
      const audience = resolveAuthorizedAudience(options.getSourceContext(), context.authority);
      if (!audience) {
        return buildEmptyBatch(context.authority, context.cursor, cursorCache);
      }

      const document = options.getDocument();
      if (!document) {
        return buildEmptyBatch(context.authority, context.cursor, cursorCache);
      }

      const derived = deriveTaskContributions(document, audience, parseNowMs(context.now), context.signal);
      throwIfAborted(context.signal);

      return buildBoundedBatch(
        {
          docRev: document.rev,
          authority: context.authority,
          cursor: context.cursor,
          signals: derived.signals,
          suppressions: derived.suppressions,
          opportunities: derived.opportunities,
          maxSignals,
        },
        cursorCache,
      );
    },
  });
}
