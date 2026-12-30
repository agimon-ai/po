import { useT } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useTaskRun, type TaskRunProps } from './useTaskRun';
export function TaskRunView(props: TaskRunProps) {
  const t = useT();
  const { agent, status, failed, draft, lines } = useTaskRun(props, t);
  return (
    <ScrollView style={styles.canvas}>
      <View style={styles.card}>
        <View style={styles.header}>
          <Button
            variant="ghost"
            accessibilityLabel={t('team.ui.taskRunBack', 'Back to task')}
            onPress={props.onBack}
            style={styles.touch}
          >
            ‹
          </Button>
          <Text style={styles.heading}>{agent}</Text>
        </View>
        <Text style={styles.status}>{status}</Text>
        <Text style={styles.heading}>{props.task.title}</Text>
        {failed ? (
          <>
            <Text style={styles.failure}>×　{t('team.ui.taskRunFailed', 'Run failed')}</Text>
            <Text style={styles.body}>
              {t('team.ui.taskRunGuidance', 'Ask Po to review what happened before trying again.')}
            </Text>
            {draft && (
              <Button onPress={draft} variant="outline" style={styles.touch}>
                {t('team.ui.taskRunFollowUp', 'Draft follow-up')}
                {'   ›'}
              </Button>
            )}
          </>
        ) : (
          lines.map((line, i) => (
            <Text key={i} style={styles.body}>
              {line}
            </Text>
          ))
        )}
      </View>
      {props.onThread && (
        <Button variant="ghost" style={styles.touch} onPress={props.onThread}>
          {t('team.ui.taskRunThread', 'Open conversation')}
        </Button>
      )}
    </ScrollView>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  canvas: { backgroundColor: theme.colors.bg },
  card: {
    padding: theme.spacing(5),
    gap: theme.spacing(4),
    borderRadius: theme.spacing(3),
    backgroundColor: theme.colors.panel,
    borderColor: theme.colors.border,
    borderWidth: 1,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  touch: { minHeight: 44, minWidth: 44 },
  heading: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  status: { color: theme.colors.dim, fontSize: theme.fontSize.sm, fontWeight: theme.fontWeight.semibold },
  body: { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
  failure: { color: theme.colors.red, fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base },
}));
