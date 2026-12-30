import type { PoFeatureAuthFailure } from '@agimon-ai/po-core/headless';

export type WebSearchAccess = 'cached' | 'indexed' | 'live';

export interface WebRunSource {
  url: string;
  title?: string;
}

export interface WebRunDetails {
  access?: WebSearchAccess;
  sharedConversation?: boolean;
  sources?: WebRunSource[];
  authFailure?: PoFeatureAuthFailure;
  truncated?: boolean;
}
