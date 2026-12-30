import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export type McpAppStatus = 'loading' | 'readOnly' | 'enabling' | 'enabled' | 'failure' | 'closed' | 'unsupported';
export interface McpAppChromeProps {
  status: McpAppStatus;
  error?: string;
  enable: () => void;
  reopen: () => void;
  children?: ReactNode;
}
type Translate = ReturnType<typeof useT>;
const LABELS: Record<McpAppStatus, (t: Translate) => string> = {
  loading: (t) => t('native.mcpApp.loading', 'Loading App…'),
  readOnly: (t) => t('native.mcpApp.readOnly', 'Read-only App. Enable interactions whenever you are ready.'),
  enabling: (t) => t('native.mcpApp.enabling', 'Waiting for your approval…'),
  enabled: (t) => t('native.mcpApp.enabled', 'Interactions enabled. Tool calls still ask for approval.'),
  failure: (t) => t('native.mcpApp.failure', 'This App could not be displayed.'),
  closed: (t) => t('native.mcpApp.closed', 'App closed.'),
  unsupported: (t) => t('native.mcpApp.unsupported', 'This device cannot securely display this App.'),
};
/** Shared deterministic story target and native controls. The container owns all effects. */
export function McpAppChrome({ status, error, enable, reopen, children }: McpAppChromeProps) {
  const t = useT();
  return (
    <View style={styles.root}>
      <View style={styles.controls}>
        <Text
          accessibilityRole={status === 'failure' ? 'alert' : undefined}
          accessibilityLiveRegion="polite"
          style={status === 'failure' ? styles.error : styles.text}
        >
          {error || LABELS[status](t)}
        </Text>
        {status === 'readOnly' || status === 'enabling' ? (
          <Button variant="secondary" disabled={status === 'enabling'} onPress={enable}>
            {t('native.mcpApp.enable', 'Enable interactions')}
          </Button>
        ) : status === 'closed' || status === 'failure' ? (
          <Button variant="secondary" onPress={reopen}>
            {t('native.mcpApp.reopen', 'Reopen App')}
          </Button>
        ) : null}
      </View>
      {children}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  root: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.borderRadius.md, overflow: 'hidden' },
  controls: { padding: theme.spacing(3), gap: theme.spacing(2), alignItems: 'flex-start' },
  text: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
}));
