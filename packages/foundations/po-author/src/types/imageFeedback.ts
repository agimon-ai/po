import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

/** Verified session artifact bytes; paths are provenance, never read authority. */
export interface AuthorImageFeedbackTarget {
  id: string;
  sessionId: string;
  originalPath: string;
  sourceSha256: string;
  data: string;
  mimeType: 'image/png';
}

export interface AuthorImageArtifactProvenance {
  id: string;
  sessionId: string;
  originalPath: string;
  sourceSha256: string;
}

export interface AuthorImageFeedbackPanelProps extends WebPluginSlotProps {
  target: AuthorImageFeedbackTarget;
}

export interface AuthorImageFeedbackContribution {
  version: 1;
  panel: ComponentType<AuthorImageFeedbackPanelProps>;
}

export function parseAuthorImageFeedbackContribution(input: unknown): AuthorImageFeedbackContribution | null {
  if (input === null || typeof input !== 'object') return null;
  const value = input as Partial<AuthorImageFeedbackContribution>;
  return value.version === 1 && typeof value.panel === 'function' ? (value as AuthorImageFeedbackContribution) : null;
}
