import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { ReviewMatchResult, ReviewPhase } from '@agimon-ai/po-core/review';

import type { ReviewNamespaceOptions } from './type';

export type { ReviewNamespaceOptions, ReviewRulesQuery } from './type';

function parseQuery(input: unknown): {
  readonly subject: string;
  readonly phase: ReviewPhase;
  readonly facts: Readonly<Record<string, string>>;
} {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Pass { subject: string, phase?: "before" | "after", facts?: Record<string, string> }.');
  }
  const { subject, phase, facts } = input as Record<string, unknown>;
  if (typeof subject !== 'string' || subject.trim().length === 0) {
    throw new Error('review.rules requires a non-empty subject string.');
  }
  const resolvedPhase: ReviewPhase = phase === undefined ? 'before' : (phase as ReviewPhase);
  if (resolvedPhase !== 'before' && resolvedPhase !== 'after') {
    throw new Error('review.rules phase must be "before" or "after".');
  }
  const resolvedFacts: Record<string, string> = {};
  if (facts !== undefined) {
    if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) {
      throw new Error('review.rules facts must be a string record.');
    }
    for (const [key, value] of Object.entries(facts as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new Error(`review.rules fact "${key}" must be a string.`);
      }
      resolvedFacts[key] = value;
    }
  }
  return { subject, phase: resolvedPhase, facts: resolvedFacts };
}

export function createReviewNamespace(options: ReviewNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'review',
    access: { caller: 'main', effect: 'read' },
    summary: 'Inspect human-language operation review rules that apply before drafting or acting.',
    declarations: `declare const review: {
  /** Read-only lookup of effective review rules for a subject, phase, and facts. Zero LLM calls. */
  rules(input: {
    subject: string;
    phase?: 'before' | 'after';
    facts?: Record<string, string>;
  }): Promise<{
    status: 'none' | 'loaded' | 'stale-last-good' | 'unavailable';
    policyReadable: boolean;
    policyRevision: string;
    rendered: boolean;
    warning?: string;
    rules: readonly {
      id: string;
      severity: 'error' | 'warn' | 'human';
      phase: 'before' | 'after';
      unavailable?: 'block';
      escalateAfter?: number;
      prose: string;
      model?: string;
      source: 'config' | 'inline';
    }[];
  }>;
};`,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Review namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      return {
        async rules(input: unknown): Promise<ReviewMatchResult> {
          if (disposed) throw new Error('Review namespace run is disposed.');
          run.signal.throwIfAborted();
          const query = parseQuery(input);
          return options.review.matchRules(query);
        },
      };
    },
  };
}
