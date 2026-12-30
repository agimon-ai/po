import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createContext, createElement, type ComponentType, type ReactNode } from 'react';

import { markdownMediaReviewSlot } from './markdownMediaSlot';

export { markdownMediaReviewSlot } from './markdownMediaSlot';

/**
 * A picture inside rendered Markdown that the person opened full screen.
 *
 * `url` is what the viewer draws: a blob URL from the host's image loader, a
 * remote URL, or a data URL for a mermaid diagram. The paths are provenance
 * for a reviewer, never read authority.
 */
export interface MarkdownMedia {
  kind: 'image' | 'mermaid';
  title: string;
  url: string;
  /** The file the image was read from, as the host addresses it. */
  sourcePath?: string;
  /** The Markdown document that embeds the picture, when it is a file. */
  documentPath?: string;
  /** The diagram text, for a mermaid fence. */
  mermaidSource?: string;
}

/** Renders the viewer's footer action for opened media, such as Author's "Open in Author" button. */
export type MarkdownMediaReview = (media: MarkdownMedia, close: () => void) => ReactNode;

export interface MarkdownMediaContextValue {
  open(media: Omit<MarkdownMedia, 'documentPath'>): void;
}

/** Set by Markdown; images and mermaid diagrams become openable only inside it. */
export const MarkdownMediaContext = createContext<MarkdownMediaContextValue | undefined>(undefined);

export interface MarkdownMediaReviewPanelProps extends WebPluginSlotProps {
  media: MarkdownMedia;
  onClose(): void;
}

export interface MarkdownMediaReviewContribution {
  version: 1;
  panel: ComponentType<MarkdownMediaReviewPanelProps>;
}

/** The installed review panel bound to a host's slot props, or undefined when none is installed. */
export function markdownMediaReview(host: WebPluginSlotProps | undefined): MarkdownMediaReview | undefined {
  // Partial host props (stories, tests) carry no slot reader; they get the plain viewer.
  const panel =
    typeof host?.slotData === 'function' ? host.slotData(markdownMediaReviewSlot)[0]?.data.panel : undefined;
  if (host === undefined || panel === undefined) return undefined;
  return (media, close) => createElement(panel, { ...host, media, onClose: close });
}

const ABSOLUTE_LENGTH = /^\s*\d*\.?\d+(?:px)?\s*$/u;

/**
 * SVG markup as an `<img>` source, sized from its viewBox when its own size is
 * relative. Mermaid writes `width="100%"`, which leaves an image with no
 * intrinsic size, so it collapses in a shrink-to-fit frame.
 *
 * A data URL rather than a blob URL: Chrome taints a canvas that draws a blob
 * SVG carrying `foreignObject` (mermaid's labels), which breaks capture.
 *
 * Parsed as HTML, not XML: mermaid's labels hold HTML such as `<br>`, which is
 * not well-formed XML, and an image of it never decodes. Serializing the parsed
 * element writes it back as valid XML.
 */
export function svgImageUrl(markup: string): string {
  const svg = new DOMParser().parseFromString(markup, 'text/html').querySelector('svg');
  if (svg === null) return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  const width = svg.getAttribute('width');
  const height = svg.getAttribute('height');
  const sized = width !== null && height !== null && ABSOLUTE_LENGTH.test(width) && ABSOLUTE_LENGTH.test(height);
  const box = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/u)
    .map(Number);
  if (!sized && box.length === 4 && box[2]! > 0 && box[3]! > 0) {
    svg.setAttribute('width', String(box[2]));
    svg.setAttribute('height', String(box[3]));
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}

/**
 * A URL a canvas can draw without being tainted. A blob URL that holds an SVG
 * is re-read and turned into a sized data URL (see `svgImageUrl`); anything
 * else is returned as is. Reading a local blob URL is not a network request.
 */
export async function drawableImageUrl(
  url: string,
  signal?: AbortSignal,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<string> {
  if (!url.startsWith('blob:')) return url;
  const blob = await (await fetcher(url, signal === undefined ? {} : { signal })).blob();
  return blob.type.startsWith('image/svg+xml') ? svgImageUrl(await blob.text()) : url;
}
