// Imports nothing at runtime: the web and native cards share it.
import type { ToolResultView } from '@agimon-ai/po-core/web';

import type { RenderImageMetadata } from '../../../../../../types/renderImages';

export interface DesignToolTile {
  id: string;
  label: string;
  src: string;
  /** The saved render behind the picture, when Activity kept it; opening it reads the saved copy. */
  artifact?: RenderImageMetadata;
}

export interface DesignToolView {
  /** The namespace member, such as `componentVisual`. */
  member: string;
  summary: string;
  tiles: DesignToolTile[];
  warnings: string[];
  lines: string[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isArtifact(value: unknown): value is RenderImageMetadata {
  const item = record(value);
  return typeof item.id === 'string' && typeof item.label === 'string' && typeof item.componentName === 'string';
}

/** What a recorded `design.*` call shows: its member, a one-line summary, its screenshots and its text. */
export function designToolView(
  args: Readonly<Record<string, unknown>>,
  result: ToolResultView | null,
  t?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string,
): DesignToolView {
  const details = record(result?.details);
  const member = text(details.member) || 'call';
  const summary =
    member === 'componentVisual'
      ? [
          text(args.componentName),
          text(args.storyName),
          args.darkMode === true ? (t?.('styleSystem.tool.dark', 'dark') ?? 'dark') : '',
        ]
          .filter((part) => part !== '')
          .join(' · ')
      : text(args.storyPath) || text(args.targetPath) || text(args.reportPath) || text(args.appPath);
  const artifacts = Array.isArray(details.artifacts) ? details.artifacts.filter(isArtifact) : [];
  const tiles: DesignToolTile[] = [];
  const lines: string[] = [];
  for (const block of result?.content ?? []) {
    const { type, data, mimeType, text: blockText } = record(block);
    if (type === 'text' && typeof blockText === 'string') lines.push(...blockText.split('\n'));
    if (type !== 'image' || typeof data !== 'string' || typeof mimeType !== 'string') continue;
    const artifact = artifacts[tiles.length];
    tiles.push({
      id: artifact?.id ?? `picture-${String(tiles.length)}`,
      label:
        artifact?.label ??
        (summary ||
          (t?.('styleSystem.ui.screenshotNumber', 'Screenshot {number}', { number: tiles.length + 1 }) ??
            `Screenshot ${String(tiles.length + 1)}`)),
      src: `data:${mimeType};base64,${data}`,
      ...(artifact === undefined ? {} : { artifact }),
    });
  }
  const warnings = Array.isArray(details.warnings)
    ? details.warnings.filter((item): item is string => typeof item === 'string')
    : [];
  return { member, summary, tiles, warnings, lines: lines.length === 1 && lines[0] === '' ? [] : lines };
}
