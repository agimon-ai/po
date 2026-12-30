import type { FileItem } from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

/*
 * The parts of Artifacts' `artifacts.source` slot this plugin uses. Web plugins never import each
 * other, so these mirror `@agimon-ai/po-artifact`'s `artifactSource.ts`.
 */

export type ArtifactSourceIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean; size?: number }>;

/** A titled group inside a section body. */
export interface ArtifactSourceGroupProps {
  title: string;
  meta?: string;
  children: ReactNode;
}

/** An image tile: Artifacts draws the thumbnail, the New mark and the actions menu, and opens the file. */
export interface ArtifactSourceTileProps {
  item: FileItem;
  label: string;
  caption: string;
}

/** A file row: Artifacts draws the New mark, the age and the actions menu, and opens the file. */
export interface ArtifactSourceRowProps {
  item: FileItem;
  label: string;
  icon?: ArtifactSourceIcon;
  strong?: boolean;
  /** Replaces the New mark, such as a live `Writing` or a `Review` ask. */
  badge?: ReactNode;
}

/** What a section body receives: this source's files only, paths relative to the session artifact folder. */
export interface ArtifactSourcePanelProps {
  sessionId: string;
  items: readonly FileItem[];
  now: number;
  /** The person's search, already applied to `items`. */
  query: string;
  Group: ComponentType<ArtifactSourceGroupProps>;
  Tile: ComponentType<ArtifactSourceTileProps>;
  Row: ComponentType<ArtifactSourceRowProps>;
}

/** Data placed in `artifacts.source`: one section of the Artifacts face, for the folders this plugin writes. */
export interface ArtifactSourceContribution {
  version: 1;
  label: string;
  icon: ArtifactSourceIcon;
  folders: readonly string[];
  /** Files in these folders not worth listing: never shown, counted or in Recent. */
  omit?: (item: FileItem) => boolean;
  panel: ComponentType<ArtifactSourcePanelProps>;
}
