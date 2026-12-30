import type { PoWebSearchRequest, PoWebSearchService } from '@agimon-ai/po-core/headless';
import type { CodexBackendService } from '@agimon-ai/po-core/sharedModels';

export interface ChatgptWebSearchOptions {
  readonly backend: CodexBackendService;
  readonly sessionId: string;
  /** Returns the active ChatGPT model id when the session uses OpenAI Codex; undefined otherwise. */
  readonly model?: () => string | undefined;
}

export interface ChatgptWebSearchRequest extends PoWebSearchRequest {
  readonly sessionId?: string;
  readonly model?: string;
}

export type ChatgptWebSearchClient = PoWebSearchService;
