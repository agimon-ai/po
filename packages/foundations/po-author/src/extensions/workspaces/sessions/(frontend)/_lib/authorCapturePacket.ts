import type { t as Translate } from '@agimon-ai/po-core/web';
import type { WebPluginContextItem } from '@agimon-ai/po-core/web';

import { validAuthorStroke } from './authorRegions';
import type { AuthorCrop, AuthorDocumentInput, AuthorNativeAnchor, AuthorRegionDraft } from './authorViewportTypes';

/** Only the immutable document facts capture needs, independent of any host's workspace store. */
export type AuthorCaptureDocument = Pick<
  AuthorDocumentInput,
  'path' | 'kind' | 'sourceSha256' | 'storyPreview' | 'imageArtifact' | 'markdownMedia'
> & { version: number };

export const AUTHOR_CAPTURE_MAX_DIMENSION = 1600;
export const AUTHOR_CAPTURE_MAX_BYTES = 2 * 1024 * 1024;
export const AUTHOR_PACKET_MAX_BYTES = 64 * 1024;
export const AUTHOR_COMMENT_MAX_BYTES = 2 * 1024;
export const AUTHOR_QUOTE_MAX_BYTES = 4 * 1024;
export const AUTHOR_REGION_COLORS = [
  '#ff5f57',
  '#00c2ff',
  '#ffd166',
  '#b388ff',
  '#4ade80',
  '#ff8c42',
  '#f472b6',
  '#2dd4bf',
  '#a3e635',
  '#60a5fa',
  '#e879f9',
  '#facc15',
  '#34d399',
  '#fb7185',
  '#818cf8',
  '#22d3ee',
] as const;

export interface AuthorCapturePacketRegion {
  id: string;
  ordinal: number;
  comment: string;
  version: number;
  mode: 'region' | 'point';
  quote?: string;
  anchor: AuthorNativeAnchor;
  stroke?: AuthorRegionDraft['stroke'];
  viewport: AuthorRegionDraft['viewport'];
  voiceGrid?: AuthorRegionDraft['voiceGrid'];
}

export interface AuthorCapturePacket {
  version: 1;
  captureId: string;
  capturedAt: number;
  document: {
    path: string;
    alias?: string;
    kind: AuthorDocumentInput['kind'];
    revision: number;
    sourceSha256?: string;
    storyPreview?: AuthorDocumentInput['storyPreview'];
    imageArtifact?: AuthorDocumentInput['imageArtifact'];
    markdownMedia?: AuthorDocumentInput['markdownMedia'];
  };
  regions: AuthorCapturePacketRegion[];
}

export interface AuthorCaptureProvider {
  capture(signal?: AbortSignal): Promise<{ data: string; mimeType: 'image/png' | 'image/jpeg' }>;
}

// Count UTF-8 bytes without a host encoder. Lone surrogates encode as U+FFFD (three bytes).
function bytes(value: string): number {
  let length = 0;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

/** Capture DTOs are JSON; detach nested provenance and anchors without host clone APIs. */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function utf8Prefix(value: string, limit: number): string {
  if (bytes(value) <= limit) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytes(value.slice(0, middle)) <= limit) low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

export function createAuthorCapturePacket(
  captureId: string,
  capturedAt: number,
  document: AuthorCaptureDocument,
  regions: readonly AuthorRegionDraft[],
  alias?: string,
): AuthorCapturePacket {
  if (regions.length === 0 || regions.length > 16) throw new Error('Capture requires between 1 and 16 regions.');
  if (document.kind === 'story-preview' && document.storyPreview === undefined) {
    throw new Error('Story preview capture requires source provenance.');
  }
  const packet: AuthorCapturePacket = {
    version: 1,
    captureId,
    capturedAt,
    document: {
      path: document.path,
      ...(alias === undefined ? {} : { alias }),
      kind: document.kind,
      revision: document.version,
      ...(document.sourceSha256 === undefined ? {} : { sourceSha256: document.sourceSha256 }),
      ...(document.storyPreview === undefined ? {} : { storyPreview: cloneJson(document.storyPreview) }),
      ...(document.imageArtifact === undefined ? {} : { imageArtifact: { ...document.imageArtifact } }),
      ...(document.markdownMedia === undefined ? {} : { markdownMedia: { ...document.markdownMedia } }),
    },
    regions: regions.map((region, index) => {
      if (
        region.documentPath !== document.path ||
        region.revision !== document.version ||
        region.sourceSha256 !== document.sourceSha256
      ) {
        throw new Error(`Region ${String(index + 1)} is stale for the focused document.`);
      }
      if (
        region.stroke !== undefined &&
        (!validAuthorStroke(region.stroke) || !('rect' in region.anchor) || region.mode !== 'region')
      ) {
        throw new Error(`Region ${String(index + 1)} has invalid feedback stroke geometry.`);
      }
      if (region.comment.trim() === '') throw new Error(`Region ${String(index + 1)} requires a comment.`);
      if (bytes(region.comment) > AUTHOR_COMMENT_MAX_BYTES) {
        throw new Error(`Region ${String(index + 1)} comment exceeds 2 KiB.`);
      }
      return {
        id: region.id,
        ordinal: index + 1,
        comment: region.comment,
        version: region.version ?? 1,
        mode: region.mode ?? ('point' in region.anchor ? 'point' : 'region'),
        ...(region.quote === undefined ? {} : { quote: utf8Prefix(region.quote, AUTHOR_QUOTE_MAX_BYTES) }),
        anchor: cloneJson(region.anchor),
        ...(region.stroke === undefined ? {} : { stroke: region.stroke.map((point) => ({ ...point })) }),
        viewport: { ...region.viewport },
        ...(region.voiceGrid === undefined ? {} : { voiceGrid: { ...region.voiceGrid } }),
      };
    }),
  };
  if (bytes(JSON.stringify(packet)) > AUTHOR_PACKET_MAX_BYTES) throw new Error('Author capture packet exceeds 64 KiB.');
  return packet;
}

function percent(value: number): string {
  return `${String(Math.round(value * 1_000) / 10)}%`;
}

function rectLocation(rect: AuthorCrop): string {
  return `x ${percent(rect.x)}, y ${percent(rect.y)}, w ${percent(rect.width)}, h ${percent(rect.height)}`;
}

/** Context stays below the host limit even when paths and anchor locations are unusually long. */
export function authorDocumentContextContent(
  path: string,
  alias: string | undefined,
  annotations: readonly AuthorRegionDraft[],
): string {
  const heading = `Author document: ${path}${alias === undefined ? '' : ` (canvas ${alias})`}`;
  // ponytail: Comments are previews, not submitted annotations. Keep each preview short.
  const drafts = annotations.map(
    (region, index) => `(${index + 1}) ${region.comment.slice(0, 1000)} [${anchorLocation(region.anchor)}]`,
  );
  return utf8Prefix(
    [heading, ...(drafts.length === 0 ? [] : ['Unsent annotations (not yet submitted):', ...drafts])].join('\n'),
    AUTHOR_PACKET_MAX_BYTES,
  );
}

function anchorLocation(anchor: AuthorNativeAnchor): string {
  switch (anchor.kind) {
    case 'text-range':
      return anchor.startLine === anchor.endLine
        ? `line ${String(anchor.startLine)}`
        : `lines ${String(anchor.startLine)}-${String(anchor.endLine)}`;
    case 'cell':
      return `${anchor.sheet === undefined ? '' : `${anchor.sheet}!`}${anchor.location}`;
    case 'slide-element':
      return `slide ${String(anchor.slide)}: ${anchor.location}`;
    case 'image-rect':
      return `image ${rectLocation(anchor.rect)}`;
    case 'pdf-page-rect':
      return `page ${String(anchor.page)}, ${rectLocation(anchor.rect)}`;
    case 'video-time-rect':
      return `time ${anchor.timeSeconds.toFixed(3)}s${anchor.frame === undefined ? '' : `, frame ${String(anchor.frame)}`}, ${rectLocation(anchor.rect)}`;
    case 'story-preview-rect':
      return `story preview ${anchor.element === undefined ? '' : `${anchor.element.selector}, `}${rectLocation(anchor.rect)}`;
    case 'image-point':
      return `image point x ${percent(anchor.point.x)}, y ${percent(anchor.point.y)}`;
    case 'pdf-page-point':
      return `page ${String(anchor.page)}, point x ${percent(anchor.point.x)}, y ${percent(anchor.point.y)}`;
    case 'video-time-point':
      return `time ${anchor.timeSeconds.toFixed(3)}s, point x ${percent(anchor.point.x)}, y ${percent(anchor.point.y)}`;
    case 'story-preview-point':
      return `story preview ${anchor.element === undefined ? '' : `${anchor.element.selector}, `}point x ${percent(anchor.point.x)}, y ${percent(anchor.point.y)}`;
    case 'html-rect':
      return `rendered page ${anchor.element === undefined ? '' : `${anchor.element.selector}, `}${rectLocation(anchor.rect)}`;
    case 'html-point':
      return `rendered page ${anchor.element === undefined ? '' : `${anchor.element.selector}, `}point x ${percent(anchor.point.x)}, y ${percent(anchor.point.y)}`;
  }
}

function storyPreviewProvenance(packet: AuthorCapturePacket): string | undefined {
  const preview = packet.document.storyPreview;
  if (preview === undefined) return undefined;
  const sources = preview.sources.map((source) => `- ${source.path} (sha256 ${source.sha256})`).join('\n');
  return [
    'Story preview source (edit these sources, never the generated preview artifact):',
    `Project: ${preview.projectPath}`,
    `Story: ${preview.storyPath}#${preview.storyExport}`,
    `Build revision: ${preview.buildRevision}`,
    `Viewport: ${String(preview.viewport.width)}x${String(preview.viewport.height)}`,
    'Sources:',
    sources,
    'After editing the underlying story or component source, rebuild the preview before treating it as visually verified.',
  ].join('\n');
}

function filePath(path: string): string {
  return path.startsWith('artifact:') ? `${path} (relative to the session artifact folder)` : path;
}

function markdownMediaProvenance(packet: AuthorCapturePacket): string | undefined {
  const media = packet.document.markdownMedia;
  if (media === undefined) return undefined;
  const lines = [
    media.kind === 'mermaid'
      ? 'Reviewed a mermaid diagram rendered from Markdown. Change the diagram by editing its source.'
      : 'Reviewed an image shown in rendered Markdown. Change it by editing or regenerating its source file.',
  ];
  if (media.sourcePath !== undefined) lines.push(`Source image: ${filePath(media.sourcePath)}`);
  if (media.documentPath !== undefined) lines.push(`Embedded in document: ${filePath(media.documentPath)}`);
  if (media.documentPath === undefined && media.sourcePath === undefined) {
    lines.push('Embedded in a conversation message, not a file.');
  }
  if (media.mermaidSource !== undefined) lines.push('Mermaid source:', '```mermaid', media.mermaidSource, '```');
  return lines.join('\n');
}

export function authorCaptureContext(packet: AuthorCapturePacket, t?: typeof Translate): WebPluginContextItem {
  const metadata = JSON.stringify(packet);
  if (bytes(metadata) > AUTHOR_PACKET_MAX_BYTES) throw new Error('Author capture packet exceeds 64 KiB.');
  const annotations = packet.regions
    .map(
      (region) =>
        `(${String(region.ordinal)}) ${region.comment} [${anchorLocation(region.anchor)}]\nregionId: ${JSON.stringify(region.id)}${region.quote ? `\nQuoted text: ${region.quote}` : ''}`,
    )
    .join('\n\n');
  const artifact = packet.document.imageArtifact;
  const provenance =
    artifact === undefined
      ? (markdownMediaProvenance(packet) ??
        storyPreviewProvenance(packet) ??
        (packet.document.kind === 'html'
          ? 'Annotations mark the rendered page. Locations are relative to the visible frame; the selector and quoted text name the marked element. Change the page by editing this HTML source.'
          : undefined))
      : [
          'Generated image feedback: preserve the original image; generate a new refinement only when requested.',
          `Original artifact: ${artifact.id} (session ${artifact.sessionId})`,
          `Original canonical path: ${artifact.originalPath}`,
          `Original SHA-256: ${artifact.sourceSha256}`,
          `For imagegen refinement use referenced_image_paths: ${JSON.stringify([artifact.originalPath])}`,
        ].join('\n');
  const content = provenance === undefined ? annotations : `${provenance}\n\nAnnotations:\n${annotations}`;
  const fences = JSON.stringify({
    expectedRevision: packet.document.revision,
    expectedSourceSha256: packet.document.sourceSha256,
  });
  return {
    kind: 'author-capture',
    source: 'author',
    id: packet.captureId,
    label:
      t === undefined
        ? `${packet.regions.length} annotation${packet.regions.length === 1 ? '' : 's'} · ${packet.document.path}`
        : packet.regions.length === 1
          ? t('author.ui.annotationChipOne', '{count} annotation · {path}', {
              count: packet.regions.length,
              path: packet.document.path,
            })
          : t('author.ui.annotationChipMany', '{count} annotations · {path}', {
              count: packet.regions.length,
              path: packet.document.path,
            }),
    content: `Author document: ${packet.document.path}${packet.document.alias === undefined ? '' : ` (canvas ${packet.document.alias})`}\nMutation fences: ${fences}\n${content}`,
    metadata,
  };
}
