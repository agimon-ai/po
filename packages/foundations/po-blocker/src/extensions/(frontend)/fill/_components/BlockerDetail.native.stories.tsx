import { Badge, Button, fontOf, Panel, PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native.d.ts';

const meta = { title: 'Native/Home/Blockers/Detail', tags: ['style-system', 'mockup', 'native'] };
export default meta;
function Target({ dark = false, stale = false }: { dark?: boolean; stale?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const [changed, setChanged] = useState(stale);
  const [review, setReview] = useState(false);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Text style={styles.heading} accessibilityRole="header">
          Blocker details
        </Text>
        <Panel>
          <View style={styles.stack}>
            {changed ? (
              <>
                <Text accessibilityRole="header" style={styles.title}>
                  This request changed
                </Text>
                <Text accessibilityLiveRegion="polite" style={styles.body}>
                  Nothing was sent. Refresh to review the latest draft.
                </Text>
                <Button variant="primary" onPress={() => setChanged(false)}>
                  Refresh request
                </Button>
              </>
            ) : (
              <>
                <Badge tone="magenta">Needs your approval</Badge>
                <Text accessibilityRole="header" style={styles.title}>
                  Publish release notes?
                </Text>
                <Text style={styles.body}>
                  Tuck wants to post this draft to the public changelog. Anyone can read it.
                </Text>
                <View style={styles.draft}>
                  <Text style={styles.title}>Draft 42 · Revision 3</Text>
                  <Text style={styles.body}>
                    Version 2 adds offline reading. Save an article to read it without a connection.
                  </Text>
                </View>
                <Text style={styles.body}>Publication is paused. Other release checks can continue.</Text>
                <Text style={styles.body}>
                  Opening this request does not approve it. Publishing requires device verification.
                </Text>
                {review ? (
                  <Text accessibilityLiveRegion="polite" style={styles.title}>
                    Approval review · Draft 42 · Revision 3
                  </Text>
                ) : (
                  <Button variant="primary" onPress={() => setReview(true)}>
                    Review approval
                  </Button>
                )}
              </>
            )}
          </View>
        </Panel>
      </ScrollView>
    </PoNativeProvider>
  );
}
export const Playground = { render: () => <Target /> };
export const Detail = { render: () => <Target /> };
export const DetailDark = { render: () => <Target dark /> };
export const Changed = { render: () => <Target stale /> };
const styles = StyleSheet.create((theme) => ({
  screen: { width: 360, height: 800, backgroundColor: theme.colors.bg },
  stack: { padding: theme.spacing(4), gap: theme.spacing(3) },
  draft: { padding: theme.spacing(3), gap: theme.spacing(2), backgroundColor: theme.colors.bg },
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
