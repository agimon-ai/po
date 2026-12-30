import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { CalendarIcon, RailItem } from '@agimon-ai/po-native-components';

/** The phone drawer's Calendar row, opening the Calendar page. */
export function CalendarRailItem({ openPage }: WebPluginSlotProps) {
  const t = useT();
  return (
    <RailItem
      icon={CalendarIcon}
      label={t('calendar.ui.calendar', 'Calendar')}
      testID="calendar-open"
      onPress={() => openPage?.('calendar')}
    />
  );
}
