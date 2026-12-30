import { t, useT, type SlotDeclaration, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { TransientTab } from '@agimon-ai/po-core/web';
import { Alert, Image, Pressable, type ImageProps } from 'react-native';

interface ImageSource {
  sessionId: string;
  data: string;
  mimeType: string;
  title: string;
}

// Duck-typed like the artifact browser: shared UI never imports an optional mode.
const authorImages: SlotDeclaration<{
  createImageTab(input: ImageSource): Promise<TransientTab>;
}> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as { version?: unknown; createImageTab?: unknown };
    return action.version === 1 && typeof action.createImageTab === 'function'
      ? (action as { createImageTab(input: ImageSource): Promise<TransientTab> })
      : null;
  },
};

export interface ToolResultImageProps extends Omit<ImageProps, 'source'> {
  host: Pick<WebPluginSlotProps, 'sessionId' | 'slotData' | 'openTransientTab' | 'openTab'>;
  data: string;
  mimeType: string;
}

/** With Author installed, opens a picture in its feedback canvas; undefined without Author or a session. */
export function authorImageOpener(host: ToolResultImageProps['host']) {
  const { sessionId } = host;
  const action = sessionId === null ? undefined : host.slotData?.(authorImages)[0]?.data;
  if (sessionId === null || action === undefined) return undefined;
  return async (image: Omit<ImageSource, 'sessionId'>) => {
    try {
      const tab = await action.createImageTab({ sessionId, ...image });
      host.openTransientTab(tab);
      host.openTab(tab.id);
    } catch (error) {
      Alert.alert(
        t('nativeComponents.toolResultImage.openFailed', "Couldn't open this image"),
        error instanceof Error ? error.message : String(error),
      );
    }
  };
}

/** Keeps the thumbnail's appearance; with Author installed, a tap opens its feedback canvas. */
export function ToolResultImage({
  host,
  data,
  mimeType,
  accessibilityLabel: accessibilityLabelProp,
  ...props
}: ToolResultImageProps) {
  const t = useT();
  const accessibilityLabel = accessibilityLabelProp ?? t('nativeComponents.markdown.image', 'Image');
  const open = authorImageOpener(host);
  const image = (
    <Image {...props} source={{ uri: `data:${mimeType};base64,${data}` }} accessibilityLabel={accessibilityLabel} />
  );
  if (open === undefined) return image;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('nativeComponents.toolResultImage.open', 'Open {name} in Author', {
        name: accessibilityLabel,
      })}
      accessibilityHint={t('nativeComponents.toolResultImage.openHint', 'View full size and give feedback')}
      onPress={() => open({ data, mimeType, title: accessibilityLabel })}
    >
      {image}
    </Pressable>
  );
}
