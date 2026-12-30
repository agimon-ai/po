import type { AnchorBudget } from '../messageAnchors/type';
import type { CompactResult, ValidatedCompactOptions } from '../nativeAutocompact/curation';

export interface CompactActiveToolRequest extends ValidatedCompactOptions {
  readonly toolCallId: string;
  readonly signal: AbortSignal;
  readonly check: () => void;
}

export interface AutocompactAccess {
  snapshot(): Promise<{ entries: readonly unknown[]; cycle: number; phase: string; budget?: AnchorBudget }>;
  mutate(
    action: 'anchor' | 'unanchor',
    entryId: string,
    check: () => void,
  ): Promise<{ changed: boolean; entryId: string }>;
  compactActiveTool?(request: CompactActiveToolRequest): Promise<CompactResult>;
}
