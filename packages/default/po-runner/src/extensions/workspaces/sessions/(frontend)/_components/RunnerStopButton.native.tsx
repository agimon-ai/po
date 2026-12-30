import { useT } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import type { StyleProp, ViewStyle } from 'react-native';

/**
 * The phone's one Stop control, as the web's: a pending stop wins (disabled),
 * then a failed stop (offer it again), then plain Stop. Calm outline at rest;
 * the Button's hitSlop pads it to the 44pt tap target.
 */
export function RunnerStopButton({
  name,
  stopping,
  failed = false,
  onStop,
  testID,
  style,
}: {
  name: string;
  stopping: boolean;
  failed?: boolean;
  onStop: () => void;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useT();
  const retry = !stopping && failed;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={stopping}
      accessibilityState={{ busy: stopping }}
      {...(testID === undefined ? {} : { testID })}
      accessibilityLabel={t('runner.ui.stopRunnerName', 'Stop runner: {name}', { name })}
      onPress={() => {
        if (!stopping) onStop();
      }}
      {...(style === undefined ? {} : { style })}
    >
      {stopping
        ? t('runner.ui.stoppingLabelProgress', 'Stopping…')
        : retry
          ? t('runner.ui.stopFailedRetryLabel', "Couldn't stop · Try again")
          : t('runner.ui.stopLabel', 'Stop')}
    </Button>
  );
}
