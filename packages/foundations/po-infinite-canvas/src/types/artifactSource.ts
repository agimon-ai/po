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
  icon?: ArtifactSourceIcon | null;
  strong?: boolean;
  badge?: ReactNode;
}

/** What a section body receives: this source's files only, paths relative to the session artifact folder. */
export interface ArtifactSourcePanelProps {
  sessionId: string;
  items: readonly FileItem[];
  now: number;
  /** The person's search, for anything the panel lists beyond `items`. */
  query: string;
  /** Opens a workspace path or `artifact:<path>` in Author; absent without Author. */
  openInAuthor?: (path: string) => void;
  Group: ComponentType<ArtifactSourceGroupProps>;
  Tile: ComponentType<ArtifactSourceTileProps>;
  Row: ComponentType<ArtifactSourceRowProps>;
}

/** One small control in the open section's header, beside the count. */
export interface ArtifactSourceActionProps {
  sessionId: string;
  openInAuthor?: (path: string) => void;
}

/** Data placed in `artifacts.source`: one section of the Artifacts face. */
export interface ArtifactSourceContribution {
  version: 1;
  label: string;
  icon: ArtifactSourceIcon;
  folders: readonly string[];
  /** Claims artifact files no folder claims, such as `*.canvas.json`. */
  match?: (path: string) => boolean;
  /** Also lists session temporary files `match` accepts, as `temporary:<path>`. */
  temporary?: true;
  panel: ComponentType<ArtifactSourcePanelProps>;
  action?: ComponentType<ArtifactSourceActionProps>;
}
