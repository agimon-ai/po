export type AnchorMessage = {
  entryId: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp?: number;
};

export type AnchorChange = {
  version: 1;
  action: 'anchor' | 'unanchor';
  targetEntryId: string;
  timestamp: number;
};

export type AnchorBudget = {
  limitTokens: number;
  usedTokens: number;
  truncated: string[];
  references: string[];
  omitted: string[];
};
