/*
 * Step 0 native visual design targets for ScriptsPanelSection (D1 gate).
 */
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  fontOf,
  PoNativeProvider,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

function NativeScriptsPanelTarget({ scheme, expanded }: { scheme: 'dark' | 'light'; expanded: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={styles.sheet}>
        <View style={styles.phone}>
          <Text style={styles.sectionLabel}>BACKGROUND SCRIPTS</Text>
          <View style={styles.row}>
            <Dot tone="yellow" pulse />
            <View style={styles.flex}>
              <Text style={styles.title} numberOfLines={1}>
                Crawl the docs site
              </Text>
              <Text style={styles.sub} numberOfLines={1}>
                2 calls · logsink.search
              </Text>
            </View>
            <ChevronRightIcon size={16} color="dim" />
            <Button variant="ghost" size="sm" onPress={() => undefined}>
              Stop
            </Button>
          </View>
          <View style={styles.row}>
            {expanded ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
            <Text style={styles.sub}>Recent scripts (2)</Text>
          </View>
          {expanded ? (
            <>
              <View style={styles.row}>
                <Dot tone="green" size="xs" />
                <View style={styles.flex}>
                  <Text style={styles.title} numberOfLines={1}>
                    Verify login flow
                  </Text>
                  <Text style={styles.sub} numberOfLines={1}>
                    4 calls · 2m ago
                  </Text>
                </View>
                <StatusBadge tone="ok">Completed</StatusBadge>
                <ChevronRightIcon size={16} color="dim" />
              </View>
              <View style={styles.row}>
                <Dot tone="red" size="xs" />
                <View style={styles.flex}>
                  <Text style={styles.title} numberOfLines={1}>
                    Check API schema
                  </Text>
                  <Text style={styles.sub} numberOfLines={1}>
                    3 calls · 5m ago
                  </Text>
                </View>
                <StatusBadge tone="error">Failed</StatusBadge>
                <ChevronRightIcon size={16} color="dim" />
              </View>
            </>
          ) : null}
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Codemode/ScriptsPanelSection Target (native)',
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <NativeScriptsPanelTarget scheme="dark" expanded /> };
export const PlaygroundLight = {
  name: 'Playground Light',
  render: () => <NativeScriptsPanelTarget scheme="light" expanded />,
};
export const Collapsed = { render: () => <NativeScriptsPanelTarget scheme="dark" expanded={false} /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sheet: { padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  phone: {
    width: 390,
    gap: theme.spacing(1.5),
    padding: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
  },
  sectionLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
  },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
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
