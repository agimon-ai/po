import type { SlotDeclaration } from '@agimon-ai/po-core/web';
import type { FileItem } from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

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

/** An image tile: Artifacts draws the thumbnail, the New mark and the actions menu, and opens the file. */
export interface ArtifactSourceTileProps {
  item: FileItem;
  /** Accessible name of the image, such as its prompt. */
  label: string;
  /** One quiet line under the tile, such as `Dark theme` or `8:56 am`. */
  caption: string;
}

/** A file row: Artifacts draws the New mark, the age and the actions menu, and opens the file. */
export interface ArtifactSourceRowProps {
  item: FileItem;
  label: string;
  /** Defaults to a file icon; `null` draws none, for a section whose rows are all one kind. */
  icon?: ArtifactSourceIcon | null;
  strong?: boolean;
  /** Replaces the New mark, such as a live `Writing` or a `Review` ask. */
  badge?: ReactNode;
}

/**
 * What a plugin section body receives. `items` are this source's files only,
 * already matched against the person's search, paths relative to the session's
 * artifact folder, or `temporary:<path>` for temporary files a `temporary` source
 * claims. Draw files with `Tile` and `Row` so opening, status and
 * actions stay the same in every section. The panel always mounts; render
 * nothing when there is nothing to show and the host shows its empty text.
 */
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

/** One small control in the open section's header, beside the count, such as `New canvas`. */
export interface ArtifactSourceActionProps {
  sessionId: string;
  openInAuthor?: (path: string) => void;
}

/** Data a plugin places in `artifacts.source`: one section of the Artifacts face, for the files it writes. */
export interface ArtifactSourceContribution {
  version: 1;
  /** Sentence case row label, such as `Images`. */
  label: string;
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  icon: ArtifactSourceIcon;
  /** Top-level folders of the session artifact folder this plugin writes, such as `generated-images`. Empty only with `match`. */
  folders: readonly string[];
  /** Claims artifact files no folder claims, anywhere in the artifact folder, such as `*.canvas.json`. First fill wins. */
  match?: (path: string) => boolean;
  /** Also lists session temporary files `match` accepts (never by folder) as `temporary:<path>`; they are never New. Needs `match`. */
  temporary?: true;
  /** Files in this section's folders not worth listing, such as blank placeholders: never shown, counted or in Recent. */
  omit?: (item: FileItem) => boolean;
  panel: ComponentType<ArtifactSourcePanelProps>;
  action?: ComponentType<ArtifactSourceActionProps>;
}

const FOLDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
/** A function component, or a memo or forwardRef object. */
const isComponent = (value: unknown) => typeof value === 'function' || (typeof value === 'object' && value !== null);

export function parseArtifactSourceContribution(input: unknown): ArtifactSourceContribution | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.label !== 'string' || candidate.label.trim() === '' || candidate.label.length > 40) return null;
  if (candidate.translateLabel !== undefined && typeof candidate.translateLabel !== 'function') return null;
  if (!isComponent(candidate.icon) || !isComponent(candidate.panel)) return null;
  if (candidate.action !== undefined && !isComponent(candidate.action)) return null;
  if (candidate.match !== undefined && typeof candidate.match !== 'function') return null;
  if (candidate.omit !== undefined && typeof candidate.omit !== 'function') return null;
  if (candidate.temporary !== undefined && (candidate.temporary !== true || candidate.match === undefined)) return null;
  const folders = candidate.folders;
  if (!Array.isArray(folders) || folders.length > 8) return null;
  if (folders.length === 0 && candidate.match === undefined) return null;
  if (!folders.every((folder) => typeof folder === 'string' && FOLDER_PATTERN.test(folder))) return null;
  return candidate as unknown as ArtifactSourceContribution;
}

export const artifactSourceSlot: SlotDeclaration<ArtifactSourceContribution> = {
  slot: 'artifacts.source',
  description: 'Add a section to the Artifacts face for the folders a plugin writes in the session artifact folder.',
  parse: parseArtifactSourceContribution,
};
