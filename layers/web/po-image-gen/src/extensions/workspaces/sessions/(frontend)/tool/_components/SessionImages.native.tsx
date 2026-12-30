import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { ImageViewerView, type ImageTile } from './SessionImagesView.native';

type TransientTab = Parameters<WebPluginSlotProps['openTransientTab']>[0];

/**
 * The viewer shows bytes the caller already holds: the tool result's inline PNG.
 *
 * ponytail: no durable-artifact lookup, because the web only needs it for the
 * Author feedback panel and no native package contributes one. Resolve it as
 * the web's transcriptImageTab does once native Author feedback exists.
 */
export function imageViewerTab(sessionId: string, image: ImageTile): TransientTab {
  return {
    id: `image-gen-image-${encodeURIComponent(image.id)}`,
    label: image.label,
    panel: (props) => (props.sessionId === sessionId ? <ImageViewerView image={image} /> : null),
  };
}
