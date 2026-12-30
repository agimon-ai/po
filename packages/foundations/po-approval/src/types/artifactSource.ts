import type { ComponentType, ReactNode } from 'react';

/**
 * Local duck types for the `artifacts.source` slot owned by `@agimon-ai/po-artifact`, kept structural so this
 * package does not import it. Keep in step with `po-artifact/src/types/artifactSource.ts`.
 */
export interface ArtifactSourceFileItem {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly modifiedAt: number;
}

export type ArtifactSourceIcon = ComponentType<{
  className?: string;
  'aria-hidden'?: boolean;
  size?: number;
}>;

/** A titled group inside a section body. */
export interface ArtifactSourceGroupProps {
  title: string;
  meta?: string;
  /** A small status beside the title, such as `Awaiting approval`. */
  badge?: ReactNode;
  children: ReactNode;
}

export interface ArtifactSourceTileProps {
  item: ArtifactSourceFileItem;
  label: string;
  caption: string;
}

export interface ArtifactSourceRowProps {
  item: ArtifactSourceFileItem;
  label: string;
  icon?: ArtifactSourceIcon | null;
  strong?: boolean;
  badge?: ReactNode;
}

export interface ArtifactSourcePanelProps {
  sessionId: string;
  items: readonly ArtifactSourceFileItem[];
  now: number;
  query: string;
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
  match?: (path: string) => boolean;
  temporary?: true;
  panel: ComponentType<ArtifactSourcePanelProps>;
}
