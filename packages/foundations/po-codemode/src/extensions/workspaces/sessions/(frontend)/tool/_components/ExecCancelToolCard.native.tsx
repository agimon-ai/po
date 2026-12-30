import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemHeader } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore.native';
import { execCancelToolName, execCancelView } from '../_lib/execToolView';

/** The exec_cancel tool's timeline item on native, as the web's: the script stopped and where the stop landed. */
export function ExecCancelToolCard({ args, result, running, isError, sessionId }: ToolMessageRenderProps) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const subscription = backgroundScripts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const session = useSyncExternalStore(subscribe, () =>
    backgroundScripts.select(backgroundScripts.store.state, sessionId),
  );
  const view = execCancelView(args, result, { running, isError, scripts: session.scripts }, t);
  return (
    <MessageItem tone={view.tone}>
      <MessageItemHeader title={execCancelToolName} {...(view.badge === undefined ? {} : { badge: view.badge })}>
        <View testID={`tool-call-${execCancelToolName}`} style={styles.summary}>
          <Text numberOfLines={1} style={[styles.sans, styles.text]}>
            {view.summary}
          </Text>
          {view.reason === undefined ? null : (
            <Text numberOfLines={1} style={[styles.sans, styles.dim]}>
              {view.reason}
            </Text>
          )}
        </View>
      </MessageItemHeader>
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
}));
