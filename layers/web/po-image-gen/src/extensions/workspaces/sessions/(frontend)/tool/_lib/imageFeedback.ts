import type { SlotDeclaration, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

import { MAX_REFERENCE_BYTES } from '../../../../../../constants/imagegen';
import type { ImageArtifact } from '../../../../../../types/imageArtifacts';

interface ImageFeedbackContribution {
  version: 1;
  panel: ComponentType<WebPluginSlotProps & { target: ImageArtifact }>;
}

export const imageFeedbackSlot = {
  slot: 'author.image-feedback',
  parse(input) {
    if (input === null || typeof input !== 'object') return null;
    const value = input as Partial<ImageFeedbackContribution>;
    return value.version === 1 && typeof value.panel === 'function' ? (value as ImageFeedbackContribution) : null;
  },
} satisfies SlotDeclaration<ImageFeedbackContribution>;

/** Author feedback is available whenever the installed plugin contributes its panel. */
export function imageFeedbackPanel(
  props: WebPluginSlotProps,
): ComponentType<WebPluginSlotProps & { target: ImageArtifact }> | undefined {
  return props.slotData(imageFeedbackSlot)[0]?.data.panel;
}

/** Inline save failures are preview bytes, never filesystem authority. */
export function inlineImageData(src: string | undefined): string | undefined {
  const prefix = 'data:image/png;base64,';
  if (src === undefined || !src.startsWith(prefix)) return undefined;
  const data = src.slice(prefix.length);
  if (
    data.length === 0 ||
    data.length > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  )
    return undefined;
  try {
    const bytes = atob(data);
    return bytes.length <= MAX_REFERENCE_BYTES && bytes.startsWith('\x89PNG\r\n\x1a\n') ? data : undefined;
  } catch {
    return undefined;
  }
}
