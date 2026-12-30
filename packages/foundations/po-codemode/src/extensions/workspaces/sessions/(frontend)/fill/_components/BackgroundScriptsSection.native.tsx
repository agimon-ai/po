import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { ChevronRightIcon, Dot, fontOf, LiveDuration, StatusBadge } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel.native';
import { ScriptStopButton } from '../../_components/ScriptStopButton.native';
import { scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore.native';
import { scriptActivitySubtitle, scriptDisplayName } from '../../_lib/scriptFormat';

/**
 * The session's live background `exec` scripts in the native Runners group.
 * Rows become pressable inspector openers only when `script.inspectable === true`.
 */
export function BackgroundScriptsSection({
  sessionId,
  canInteract: rawCanInteract,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const subscribe = useCallback((listener: () => void) => {
    const subscription = backgroundScripts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const session = useSyncExternalStore(subscribe, () =>
    backgroundScripts.select(backgroundScripts.store.state, sessionId),
  );
  if (session.scripts.length === 0) return null;
  return (
    <View testID="activity-background-scripts">
      {session.scripts.map((script) => {
        const stopState = scriptStopUiState(session, script);
        const name = scriptDisplayName(script.label, t);
        const subtitle = scriptActivitySubtitle(script, t);
        const canInspect = script.inspectable === true && sessionId !== null;
        const canStop = sessionId !== null && canInteract && script.status === 'running';

        const content = (
          <>
            <View style={styles.line}>
              <Dot tone="yellow" pulse={script.status === 'running'} />
              <Text numberOfLines={1} style={styles.name}>
                {name}
              </Text>
              {script.status === 'reporting' ? (
                <Text style={styles.meta}>{t('codemode.ui.wrappingUpProgress', 'Wrapping up…')}</Text>
              ) : (
                <LiveDuration
                  label={t('codemode.ui.up', 'up')}
                  since={Date.parse(script.startedAt)}
                  style={styles.meta}
                />
              )}
              {canInspect ? <ChevronRightIcon size={16} color="dim" /> : null}
            </View>
            <Text numberOfLines={1} style={styles.label}>
              {subtitle}
            </Text>
          </>
        );

        return (
          <View key={script.id} testID={`activity-background-script-${script.id}`} style={styles.rowWrap}>
            <View style={styles.topLine}>
              {canInspect ? (
                <Pressable
                  testID={`activity-background-script-open-${script.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t('codemode.ui.inspectScriptName', 'Inspect script: {name}', { name })}
                  onPress={() => openTransientTab(scriptInspectorTab(script))}
                  style={({ pressed }) => [styles.rowButton, pressed && styles.pressed]}
                >
                  {content}
                </Pressable>
              ) : (
                <View style={styles.rowButton}>{content}</View>
              )}
              {canStop && stopState !== 'retry' ? (
                <ScriptStopButton
                  name={name}
                  stopping={stopState === 'stopping'}
                  variant="ghost"
                  testID={`activity-background-script-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              ) : null}
            </View>
            {canStop && stopState === 'retry' ? (
              <View testID={`activity-background-script-retry-${script.id}`} style={styles.retryRow}>
                <StatusBadge tone="error">{t('codemode.ui.couldNotStopLabel', 'Could not stop')}</StatusBadge>
                <ScriptStopButton
                  name={name}
                  stopping={false}
                  retry
                  testID={`activity-background-script-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  rowWrap: { gap: theme.spacing(1), paddingVertical: theme.spacing(1) },
  topLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  rowButton: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', gap: theme.spacing(0.5) },
  retryRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingLeft: theme.spacing(4),
  },
  pressed: { opacity: 0.6 },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  name: {
    flex: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  label: {
    paddingLeft: theme.spacing(3.5),
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
