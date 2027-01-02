import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, fontOf, Panel, SegmentedControl } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ProgressProps } from '../../../types/assistantProgress';
import type {} from '../../../types/unistyles.native';
import { profileProgressModel } from './profileProgressModel';

export function ProfileProgress(props: ProgressProps) {
  const [period, setPeriod] = useState('today');
  const model = profileProgressModel(props, period === 'week', useT());
  return (
    <>
      <View style={styles.node}>
        <View style={styles.row}>
          <Text style={styles.title}>{props.name}</Text>
          {model.attention && <Badge tone="magenta">{model.attention}</Badge>}
        </View>
        <Text style={styles.body}>
          {props.role} · {model.summary}
        </Text>
      </View>
      <Panel>
        <View style={styles.stack}>
          <Text style={styles.title} accessibilityRole="header">
            {props.name} · {props.role}
          </Text>
          {model.requests.map((item, index) => (
            <View key={item.key} style={styles.ask}>
              <Text style={styles.title}>{item.title}</Text>
              {item.detail ? <Text style={styles.body}>{item.detail}</Text> : null}
              {item.open && (
                <Button variant={index === 0 ? 'primary' : 'outline'} onPress={item.open}>
                  {item.label}
                </Button>
              )}
            </View>
          ))}
          {model.counts && (
            <>
              <SegmentedControl
                accessibilityLabel={model.period}
                options={model.periods}
                value={period}
                onValueChange={setPeriod}
                style={{ minHeight: 44 }}
              />
              <View accessibilityLiveRegion="polite" style={styles.row}>
                <View>
                  <Text style={styles.body}>{model.completed}</Text>
                  <Text style={styles.heading}>{model.counts.completedTasks}</Text>
                </View>
                <View>
                  <Text style={styles.body}>{model.credits}</Text>
                  <Text style={styles.heading}>{model.counts.verifiedRoutineCredits}</Text>
                </View>
              </View>
              <Text style={styles.body}>{model.work}</Text>
            </>
          )}
        </View>
      </Panel>
      {model.objective && (
        <>
          <Text style={styles.title} accessibilityRole="header">
            {model.objectiveTitle}
          </Text>
          <Text style={styles.body}>{model.objective}</Text>
        </>
      )}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  stack: { padding: theme.spacing(4), gap: theme.spacing(3) },
  node: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    backgroundColor: theme.colors['tint-teal'],
    borderRadius: theme.spacing(3),
  },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  ask: {
    backgroundColor: theme.colors['tint-magenta'],
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderRadius: theme.spacing(3),
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize['2xl'],
    fontWeight: theme.fontWeight.semibold,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
}));
