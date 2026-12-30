import type { FileItem } from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

/*
 * The parts of Artifacts' `artifacts.source` slot this layer uses. Web plugins never import each
 * other, so these mirror `@agimon-ai/po-artifact`'s `artifactSource.ts`.
 */

export type ArtifactSourceIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean; size?: number }>;

/** A file row: Artifacts draws the New mark, the age and the actions menu, and opens the file. */
export interface ArtifactSourceRowProps {
  item: FileItem;
  label: string;
  icon?: ArtifactSourceIcon | null;
  strong?: boolean;
  badge?: ReactNode;
}

/** What a section body receives: this source's files only, paths relative to the session artifact folder. */
export interface ArtifactSourcePanelProps {
  sessionId: string;
  items: readonly FileItem[];
  now: number;
  query: string;
  openInAuthor?: (path: string) => void;
  Row: ComponentType<ArtifactSourceRowProps>;
}

/** Data placed in `artifacts.source`: one section of the Artifacts face. */
export interface ArtifactSourceContribution {
  version: 1;
  label: string;
  icon: ArtifactSourceIcon;
  folders: readonly string[];
  match?: (path: string) => boolean;
  panel: ComponentType<ArtifactSourcePanelProps>;
}
