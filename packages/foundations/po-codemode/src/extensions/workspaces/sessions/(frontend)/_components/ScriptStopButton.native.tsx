import { useT } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';

/**
 * The one Stop control for a background script on native, as the web's ScriptStopButton: shared by the dock and the
 * exec card so its wording and accessible name never drift. Calm at rest: stopping is routine, never danger.
 */
export function ScriptStopButton({
  name,
  stopping,
  retry = false,
  onStop,
  variant = 'outline',
  testID,
}: {
  name: string;
  stopping: boolean;
  retry?: boolean;
  onStop: () => void;
  variant?: 'outline' | 'ghost';
  testID?: string;
}) {
  const t = useT();
  return (
    <Button
      {...(testID === undefined ? {} : { testID })}
      size="xs"
      variant={retry ? 'danger-outline' : variant}
      disabled={stopping}
      accessibilityState={{ busy: stopping }}
      accessibilityLabel={
        retry
          ? t('codemode.ui.retryStopScriptName', 'Retry stopping script: {name}', { name })
          : t('codemode.ui.stopScriptName', 'Stop script: {name}', { name })
      }
      onPress={() => {
        if (!stopping) onStop();
      }}
    >
      {stopping
        ? t('codemode.ui.stoppingProgress', 'Stopping…')
        : retry
          ? t('codemode.ui.tryAgainLabel', 'Try again')
          : t('codemode.ui.stopLabel', 'Stop')}
    </Button>
  );
}
