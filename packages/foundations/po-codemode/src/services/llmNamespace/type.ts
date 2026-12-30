import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { Effect } from 'effect';

import type { CodemodePackageConfig } from '../../schemas/packageConfig';

export interface LlmNamespaceOptions {
  readonly run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>;
  readonly context: PoHeadlessExecutionContext;
  readonly config: () => Promise<CodemodePackageConfig>;
}

export interface LlmRequest {
  readonly prompt: string;
  readonly input?: unknown;
  readonly system?: string;
  readonly model?: string;
  readonly maxTokens?: number;
}

export interface LlmJsonRequest extends LlmRequest {
  readonly schema: Record<string, unknown>;
}

export interface LlmNamespace {
  complete(request: LlmRequest): Promise<{ text: string; model: string }>;
  json(request: LlmJsonRequest): Promise<{ value: unknown; model: string }>;
}
