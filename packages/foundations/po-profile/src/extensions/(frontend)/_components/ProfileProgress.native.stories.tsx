import { Badge, Button, fontOf, Panel, PoNativeProvider, SegmentedControl } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native.d.ts';

const meta = { title: 'Native/Profile/Organization/Progress', tags: ['style-system', 'mockup', 'native'] };
export default meta;
function Target({ dark = false, week = false }: { dark?: boolean; week?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const [period, setPeriod] = useState(week ? 'week' : 'today');
  const [review, setReview] = useState(false);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Text style={styles.heading} accessibilityRole="header">
          Profile · Organization
        </Text>
        <Text style={styles.body}>Studio · Release assistants</Text>
        <View style={styles.node}>
          <View style={styles.row}>
            <Text style={styles.title}>Tuck</Text>
            <Badge tone="magenta">1 needs you</Badge>
          </View>
          <Text style={styles.body}>Release · 3 completed today · 1 waiting</Text>
        </View>
        <Panel>
          <View style={styles.stack}>
            <Text style={styles.title} accessibilityRole="header">
              Tuck · Release
            </Text>
            <View style={styles.ask}>
              <Text style={styles.title}>Publish release notes?</Text>
              <Text style={styles.body}>Public changelog · Draft 42 · Revision 3</Text>
              {review && (
                <>
                  <Text style={styles.body}>
                    Version 2 adds offline reading. Save an article to read it without a connection.
                  </Text>
                  <Text style={styles.body}>Nothing has been published. Approval requires device verification.</Text>
                </>
              )}
              <Button variant={review ? 'outline' : 'primary'} onPress={() => setReview(!review)}>
                {review ? 'Hide request' : 'Review request'}
              </Button>
            </View>
            <SegmentedControl
              accessibilityLabel="Progress period"
              options={[
                { value: 'today', label: 'Today' },
                { value: 'week', label: 'This week' },
              ]}
              value={period}
              onValueChange={setPeriod}
              style={{ minHeight: 44 }}
            />
            <View accessibilityLiveRegion="polite" style={styles.row}>
              <View>
                <Text style={styles.body}>Completed tasks</Text>
                <Text style={styles.heading}>{period === 'week' ? 17 : 3}</Text>
              </View>
              <View>
                <Text style={styles.body}>Routine credits</Text>
                <Text style={styles.heading}>{period === 'week' ? 8 : 2}</Text>
              </View>
            </View>
            <Text style={styles.body}>2 in progress · 1 awaiting return</Text>
          </View>
        </Panel>
        <Text style={styles.title} accessibilityRole="header">
          Objective · Offline reading
        </Text>
        <Text style={styles.body}>Needs a number</Text>
        <Text style={styles.body}>Set a target for weekly readers.</Text>
      </ScrollView>
    </PoNativeProvider>
  );
}
export const Playground = { render: () => <Target /> };
export const Today = { render: () => <Target /> };
export const TodayDark = { render: () => <Target dark /> };
export const ThisWeek = { render: () => <Target week /> };
const styles = StyleSheet.create((theme) => ({
  screen: { width: 360, height: 800, backgroundColor: theme.colors.bg },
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
