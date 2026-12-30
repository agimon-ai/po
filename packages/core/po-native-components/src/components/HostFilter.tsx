import { t } from '@agimon-ai/po-core/native';
import { ScrollView, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { selectionTick } from '../lib/haptics';
import { Button } from './Button';
import { SegmentedControl } from './SegmentedControl';

export interface HostFilterProps {
  hosts: readonly { id: string; label: string }[];
  /** null means All. This is presentation only, not a transport selection. */
  value: string | null;
  onChange: (id: string | null) => void;
  /** Off when the choice names where something lives, so exactly one computer is always chosen. */
  includeAll?: boolean;
  accessibilityLabel?: string;
}
const ALL = '';
const MAX_SEGMENTS = 3;
const MAX_SEGMENT_LABEL = 12;

/** Short names use the native segmented control; long names remain reachable by scrolling. */
export function HostFilter({
  hosts,
  value,
  onChange,
  includeAll = true,
  accessibilityLabel: accessibilityLabelProp,
}: HostFilterProps) {
  const accessibilityLabel = accessibilityLabelProp ?? t('nativeComponents.hostFilter.label', 'Filter by computer');
  const options = [
    ...(includeAll ? [{ value: ALL, label: t('nativeComponents.hostFilter.all', 'All') }] : []),
    ...hosts.map(({ id, label }) => ({ value: id, label })),
  ];
  const selected = hosts.some(({ id }) => id === value) ? value! : includeAll ? ALL : (hosts[0]?.id ?? ALL);
  if (options.length <= MAX_SEGMENTS && options.every(({ label }) => label.length <= MAX_SEGMENT_LABEL)) {
    return (
      <SegmentedControl
        options={options}
        value={selected}
        onValueChange={(id) => onChange(id || null)}
        accessibilityLabel={accessibilityLabel}
        style={styles.control}
      />
    );
  }
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={accessibilityLabel}>
      <View style={styles.choices}>
        {options.map(({ value: id, label }) => (
          <Button
            key={id}
            variant={selected === id ? 'subtle' : 'ghost'}
            accessibilityState={{ selected: selected === id }}
            style={[styles.choice, selected === id && styles.selected]}
            onPress={() => {
              selectionTick();
              onChange(id || null);
            }}
          >
            {label}
          </Button>
        ))}
      </View>
    </ScrollView>
  );
}
const styles = StyleSheet.create((theme) => ({
  control: { minHeight: 44 },
  choices: { flexDirection: 'row', gap: theme.spacing(2) },
  choice: { minHeight: 44 },
  selected: { backgroundColor: theme.colors['tint-green'], borderColor: theme.colors['edge-green'] },
}));
