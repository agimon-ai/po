import type { FileItem } from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

/*
 * The parts of Artifacts' `artifacts.source` slot this plugin uses. Web plugins never import each
 * other, so these mirror `@agimon-ai/po-artifact`'s `artifactSource.ts`.
 */

export type ArtifactSourceIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean; size?: number }>;

export interface ArtifactSourceGroupProps {
  title: string;
  meta?: string;
  children: ReactNode;
}

/** Artifacts draws the thumbnail, the New mark and the actions menu, and opens the file. */
export interface ArtifactSourceTileProps {
  item: FileItem;
  label: string;
  caption: string;
}

/** Artifacts draws the New mark, the age and the actions menu, and opens the file. */
export interface ArtifactSourceRowProps {
  item: FileItem;
  label: string;
  /** Defaults to a file icon; `null` draws none. */
  icon?: ArtifactSourceIcon | null;
  strong?: boolean;
  badge?: ReactNode;
}

/** `items` are this source's files only, matched against the search, paths relative to the session artifact folder. */
export interface ArtifactSourcePanelProps {
  sessionId: string;
  items: readonly FileItem[];
  now: number;
  query: string;
  /** Opens a workspace path or `artifact:<path>` in Author; absent without Author. */
  openInAuthor?: (path: string) => void;
  Group: ComponentType<ArtifactSourceGroupProps>;
  Tile: ComponentType<ArtifactSourceTileProps>;
  Row: ComponentType<ArtifactSourceRowProps>;
}

export interface ArtifactSourceContribution {
  version: 1;
  label: string;
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  icon: ArtifactSourceIcon;
  folders: readonly string[];
  panel: ComponentType<ArtifactSourcePanelProps>;
}
