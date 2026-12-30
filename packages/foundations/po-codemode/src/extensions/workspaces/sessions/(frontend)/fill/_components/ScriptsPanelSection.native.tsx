import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  fontOf,
  LiveDuration,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel.native';
import { ScriptStopButton } from '../../_components/ScriptStopButton.native';
import { activeRecentScripts, scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore.native';
import {
  formatRelativeAge,
  scriptActivitySubtitle,
  scriptDisplayName,
  scriptOutcomePresentation,
} from '../../_lib/scriptFormat';

/**
 * Native background scripts section rendered as the first block inside RunnersPanel's ScrollView.
 */
export function ScriptsPanelSection({
  sessionId,
  canInteract: rawCanInteract,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const [recentExpanded, setRecentExpanded] = useState(false);
  const subscribe = useCallback((listener: () => void) => {
    const subscription = backgroundScripts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const session = useSyncExternalStore(subscribe, () =>
    backgroundScripts.select(backgroundScripts.store.state, sessionId),
  );
  const now = Date.now();
  const recent = activeRecentScripts(session, now);

  if (session.scripts.length === 0 && recent.length === 0) return null;

  return (
    <View testID="scripts-panel-section" style={styles.section}>
      <Text style={styles.sectionLabel}>{t('codemode.ui.backgroundScriptsHeading', 'Background scripts')}</Text>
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
              <Text numberOfLines={1} style={[styles.title, styles.flex]}>
                {name}
              </Text>
              {script.status === 'reporting' ? (
                <Text style={styles.sub}>{t('codemode.ui.wrappingUpProgress', 'Wrapping up…')}</Text>
              ) : (
                <LiveDuration
                  label={t('codemode.ui.up', 'up')}
                  since={Date.parse(script.startedAt)}
                  style={styles.sub}
                />
              )}
              {canInspect ? <ChevronRightIcon size={16} color="dim" /> : null}
            </View>
            <Text numberOfLines={1} style={styles.subIndented}>
              {subtitle}
            </Text>
          </>
        );

        return (
          <View key={script.id} testID={`scripts-panel-live-${script.id}`} style={styles.rowWrap}>
            <View style={styles.topLine}>
              {canInspect ? (
                <Pressable
                  testID={`scripts-panel-open-${script.id}`}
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
                  testID={`scripts-panel-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              ) : null}
            </View>
            {canStop && stopState === 'retry' ? (
              <View style={styles.retryRow}>
                <StatusBadge tone="error">{t('codemode.ui.couldNotStopLabel', 'Could not stop')}</StatusBadge>
                <ScriptStopButton
                  name={name}
                  stopping={false}
                  retry
                  testID={`scripts-panel-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              </View>
            ) : null}
          </View>
        );
      })}

      {recent.length > 0 ? (
        <View testID="scripts-panel-recent">
          <Pressable
            testID="scripts-panel-recent-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: recentExpanded }}
            onPress={() => setRecentExpanded((open) => !open)}
            style={({ pressed }) => [styles.disclosure, pressed && styles.pressed]}
          >
            {recentExpanded ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
            <Text style={styles.sub}>
              {t('codemode.ui.recentScriptsCount', 'Recent scripts ({count})', { count: recent.length })}
            </Text>
          </Pressable>
          {recentExpanded
            ? recent.map((entry) => {
                const name = scriptDisplayName(entry.label, t);
                const outcome = scriptOutcomePresentation(entry.outcome, t);
                const age = formatRelativeAge(entry.endedAt, now, t);
                const callsLabel =
                  entry.callsCount !== undefined
                    ? entry.callsCount === 1
                      ? t('codemode.ui.callCountOne', '{count} call', { count: 1 })
                      : t('codemode.ui.callCount', '{count} calls', { count: entry.callsCount })
                    : '';
                const meta = [outcome.label, callsLabel, age].filter((part) => part !== '').join(' · ');
                const canInspect = entry.inspectable && sessionId !== null;
                const inner = (
                  <View style={styles.recentRow}>
                    <Dot tone={outcome.dotTone} size="xs" />
                    <View style={styles.flex}>
                      <Text numberOfLines={1} style={styles.title}>
                        {name}
                      </Text>
                      <Text numberOfLines={1} style={styles.sub}>
                        {meta}
                      </Text>
                    </View>
                    {canInspect ? <ChevronRightIcon size={16} color="dim" /> : null}
                  </View>
                );
                return canInspect ? (
                  <Pressable
                    key={entry.id}
                    testID={`scripts-panel-recent-${entry.id}`}
                    accessibilityRole="button"
                    onPress={() => openTransientTab(scriptInspectorTab(entry))}
                    style={({ pressed }) => [styles.rowButton, pressed && styles.pressed]}
                  >
                    {inner}
                  </Pressable>
                ) : (
                  <View key={entry.id} testID={`scripts-panel-recent-${entry.id}`} style={styles.rowButton}>
                    {inner}
                  </View>
                );
              })
            : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  section: {
    gap: theme.spacing(1),
    paddingBottom: theme.spacing(3),
    marginBottom: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  sectionLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
    textTransform: 'uppercase',
  },
  rowWrap: { gap: theme.spacing(1) },
  topLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  rowButton: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', gap: theme.spacing(0.5) },
  recentRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  retryRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingLeft: theme.spacing(4),
  },
  disclosure: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  pressed: { opacity: 0.6 },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  flex: { flex: 1, minWidth: 0 },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  sub: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
  subIndented: {
    paddingLeft: theme.spacing(3.5),
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
}));
