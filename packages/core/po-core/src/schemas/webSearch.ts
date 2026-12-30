import type { Effect } from 'effect';

import { defineServiceContract } from './serverScope';

/**
 * Session service that runs web search and web page open commands.
 * Optional: callers soft-inject it and decide what happens when it is absent.
 */
export const PO_WEB_SEARCH_SERVICE = 'po/web-search';

export interface PoWebSearchRequest {
  readonly commands: Readonly<Record<string, unknown>>;
  /** Optional plain-text excerpt, oldest first. Omit to send no conversation content. */
  readonly conversation?: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
  readonly access: 'cached' | 'indexed' | 'live';
}

export interface PoWebSearchResult {
  readonly output: string;
  readonly results?: readonly Record<string, unknown>[];
}

export interface PoWebSearchService {
  readonly available: Effect.Effect<boolean>;
  readonly search: (request: PoWebSearchRequest) => Effect.Effect<PoWebSearchResult, Error>;
}

export const PO_WEB_SEARCH_CONTRACT = defineServiceContract<PoWebSearchService>()(PO_WEB_SEARCH_SERVICE, {
  scope: 'session',
  description: 'Search and open web pages through the session web search provider.',
});
