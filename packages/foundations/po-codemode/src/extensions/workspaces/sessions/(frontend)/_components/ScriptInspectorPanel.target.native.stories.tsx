/*
 * Step 0 native visual design targets for ScriptInspectorPanel (D1 gate).
 */
import {
  Button,
  ChevronRightIcon,
  Dot,
  EmptyState,
  fontOf,
  PoNativeProvider,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

function NativeInspectorPhone({
  scheme,
  mode,
}: {
  scheme: 'dark' | 'light';
  mode: 'live' | 'completed' | 'offline-cached' | 'expired';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <View style={styles.navHeader}>
            <View style={styles.flex}>
              <Text style={styles.navTitle} numberOfLines={1}>
                Crawl the docs site
              </Text>
              <Text style={styles.navSubtitle}>
                {mode === 'live'
                  ? 'Running'
                  : mode === 'completed'
                    ? 'Completed'
                    : mode === 'offline-cached'
                      ? 'Offline'
                      : 'Expired'}
              </Text>
            </View>
            {mode === 'live' ? (
              <Button variant="outline" size="sm" onPress={() => undefined}>
                Stop
              </Button>
            ) : null}
          </View>
          {mode === 'expired' ? (
            <View style={styles.body}>
              <EmptyState
                title="Details are no longer available"
                description="Finished script details are retained in memory for 10 minutes."
              />
            </View>
          ) : (
            <View style={styles.body}>
              <View style={styles.metaRow}>
                <Dot tone={mode === 'completed' ? 'green' : 'yellow'} pulse={mode === 'live'} />
                <StatusBadge tone={mode === 'completed' ? 'ok' : 'running'}>
                  {mode === 'completed' ? 'Completed' : mode === 'live' ? 'Live' : 'Paused'}
                </StatusBadge>
                <Text style={styles.sub}>4m 12s</Text>
              </View>
              {mode === 'offline-cached' ? (
                <View style={styles.banner}>
                  <Text style={styles.sub}>Offline · Showing last snapshot</Text>
                  <Button variant="outline" size="sm" onPress={() => undefined}>
                    Retry
                  </Button>
                </View>
              ) : null}
              <Text style={styles.sectionLabel}>CALLS (2)</Text>
              <View style={styles.card}>
                <View style={styles.callRow}>
                  <Dot tone="green" size="xs" />
                  <Text style={styles.mono}>logsink.search</Text>
                  <View style={styles.flex} />
                  <Text style={styles.sub}>142ms</Text>
                </View>
                <View style={styles.callRow}>
                  <Dot tone="green" size="xs" />
                  <Text style={styles.mono}>browser.navigate</Text>
                  <View style={styles.flex} />
                  <Text style={styles.sub}>820ms</Text>
                </View>
              </View>
              <Text style={styles.sectionLabel}>{mode === 'completed' ? 'OUTPUT' : 'CONSOLE'}</Text>
              <View style={styles.codeBox}>
                <Text style={styles.mono}>
                  {mode === 'completed'
                    ? '{"pagesVisited": 12, "brokenLinks": 0}'
                    : '[13:18:02] Visiting https://docs.po.dev'}
                </Text>
              </View>
              <View style={styles.disclosure}>
                <ChevronRightIcon size={16} color="dim" />
                <Text style={styles.sub}>Source code (collapsed)</Text>
              </View>
            </View>
          )}
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Codemode/ScriptInspectorPanel Target (native)',
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <NativeInspectorPhone scheme="dark" mode="live" /> };
export const PlaygroundLight = {
  name: 'Playground Light',
  render: () => <NativeInspectorPhone scheme="light" mode="live" />,
};
export const Completed = { render: () => <NativeInspectorPhone scheme="dark" mode="completed" /> };
export const OfflineCached = { render: () => <NativeInspectorPhone scheme="dark" mode="offline-cached" /> };
export const Expired = { render: () => <NativeInspectorPhone scheme="dark" mode="expired" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sheet: { padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  phone: {
    width: 390,
    minHeight: 620,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
    overflow: 'hidden',
  },
  navHeader: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
  },
  navTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  navSubtitle: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
  body: { padding: theme.spacing(4), gap: theme.spacing(3) },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  banner: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.rail,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  sectionLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
  },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
    paddingHorizontal: theme.spacing(3),
  },
  callRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  codeBox: {
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  disclosure: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  flex: { flex: 1, minWidth: 0 },
  mono: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
  },
  sub: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
}));
