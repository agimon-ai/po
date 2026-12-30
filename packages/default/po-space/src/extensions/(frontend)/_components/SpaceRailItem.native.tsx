import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { FolderIcon, RailItem } from '@agimon-ai/po-native-components';

/** The phone drawer's Space row, opening the Space page. */
export function SpaceRailItem({ openPage, activePageId }: WebPluginSlotProps) {
  const t = useT();
  const active = activePageId === 'space' || activePageId?.endsWith('/space') === true;
  return (
    <RailItem
      icon={FolderIcon}
      label={t('space.ui.title', 'Space')}
      active={active}
      testID="space-open"
      onPress={() => openPage?.('space')}
    />
  );
}
