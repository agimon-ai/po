/*
 * Step 0 native visual design targets for BackgroundScriptsSection (D1 gate).
 */
import { Button, ChevronRightIcon, Dot, fontOf, PoNativeProvider, StatusBadge } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { BackgroundScriptsSection } from './BackgroundScriptsSection.native';

function NativeScriptsTarget({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Runners</Text>
          <View style={styles.row}>
            <Dot tone="yellow" pulse />
            <View style={styles.flex}>
              <Text style={styles.title} numberOfLines={1}>
                Crawl the docs site
              </Text>
              <Text style={styles.sub} numberOfLines={1}>
                2 calls · logsink.search · 4m
              </Text>
            </View>
            <ChevronRightIcon size={16} color="dim" />
            <Button variant="ghost" size="sm" onPress={() => undefined}>
              Stop
            </Button>
          </View>
          <View style={styles.row}>
            <Dot tone="yellow" pulse={false} />
            <View style={styles.flex}>
              <Text style={styles.title} numberOfLines={1}>
                Audit API schemas
              </Text>
              <Text style={styles.sub} numberOfLines={1}>
                6 calls · Wrapping up...
              </Text>
            </View>
            <ChevronRightIcon size={16} color="dim" />
          </View>
          <View style={styles.retryRow}>
            <View style={styles.row}>
              <Dot tone="yellow" pulse />
              <View style={styles.flex}>
                <Text style={styles.title} numberOfLines={1}>
                  Sync workspace metadata
                </Text>
                <Text style={styles.sub} numberOfLines={1}>
                  14 calls · browser.navigate
                </Text>
              </View>
              <ChevronRightIcon size={16} color="dim" />
            </View>
            <View style={styles.retryActions}>
              <StatusBadge tone="error">Could not stop</StatusBadge>
              <Button variant="danger-outline" size="sm" onPress={() => undefined}>
                Try again
              </Button>
            </View>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Codemode/BackgroundScriptsSection Target (native)',
  component: BackgroundScriptsSection,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <NativeScriptsTarget scheme="dark" /> };
export const PlaygroundLight = { name: 'Playground Light', render: () => <NativeScriptsTarget scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sheet: { padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  card: {
    width: 390,
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
  },
  cardTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  retryRow: { gap: theme.spacing(1.5) },
  retryActions: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: theme.spacing(4),
  },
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
}));
