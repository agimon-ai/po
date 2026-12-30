/*
 * Design target for the Settings tab, built from the approved cockpit settings kit: sentence-case
 * section titles, rows with their title and hint on the left and the control on the right, and a
 * jade edge only on a value the person changed. Mockup only: runtime code never imports it.
 */
import {
  Button,
  ChevronRightIcon,
  Dot,
  fontOf,
  GearIcon,
  HomeIcon,
  MessageIcon,
  Panel,
  SegmentedControl,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TabBar } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';

type State = 'default' | 'changed' | 'revokeFailed';

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle} accessibilityRole="header">
          {title}
        </Text>
        {description ? <Text style={styles.sectionDescription}>{description}</Text> : null}
      </View>
      <Panel style={styles.card}>{children}</Panel>
    </View>
  );
}

function Row({
  title,
  description,
  changed = false,
  last = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  changed?: boolean;
  last?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      {changed ? <View style={styles.changed} /> : null}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {typeof description === 'string' ? <Text style={styles.rowDescription}>{description}</Text> : description}
      </View>
      {children}
    </View>
  );
}

function Settings({ state, scheme }: { state: State; scheme?: DesignScheme }) {
  const changed = state === 'changed';
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              Settings
            </Text>
            <Text style={styles.description}>How Po looks and behaves on this phone.</Text>
          </View>

          <Section title="This phone">
            <Row title="iPhone" description="Paired with Vuong's MacBook Pro">
              <View style={styles.status}>
                <Dot tone="green" />
                <Text style={styles.statusText}>Connected</Text>
              </View>
            </Row>
            <Row title="Address" description="po-host.example.test" />
            <Row title="Forget this computer" description="This phone stops reaching Po until you pair it again." last>
              <Button variant="danger-outline" size="sm">
                Forget
              </Button>
            </Row>
          </Section>

          <Section title="Appearance" description="Applies to this phone only.">
            <Row title="Theme" changed={changed} description={changed ? <Reset /> : undefined}>
              <SegmentedControl
                style={styles.segments}
                options={[
                  { value: 'system', label: 'System' },
                  { value: 'light', label: 'Light' },
                  { value: 'dark', label: 'Dark' },
                ]}
                value={changed ? 'light' : 'system'}
                onValueChange={() => undefined}
                accessibilityLabel="Theme"
              />
            </Row>
            <Row title="Layout" description="Advanced, from your Po settings" last>
              <ChevronRightIcon size={16} color="faint" />
            </Row>
          </Section>

          <Section title="Trusted devices" description="Devices that can reach Po on your computer.">
            <Row
              title="iPad"
              description={
                state === 'revokeFailed' ? (
                  <Text style={styles.error}>Po could not revoke this device. Check the connection and try again.</Text>
                ) : (
                  'Last seen yesterday'
                )
              }
            >
              <Button variant="danger-outline" size="sm">
                Revoke
              </Button>
            </Row>
            <Row title="Pixel 9" description="Last seen 3 weeks ago" last>
              <Button variant="danger-outline" size="sm">
                Revoke
              </Button>
            </Row>
          </Section>
        </ScrollView>
        <TabBar
          items={[
            { key: 'home', label: 'Home', Icon: HomeIcon },
            { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
            { key: 'settings', label: 'Settings', Icon: GearIcon },
          ]}
          activeKey="settings"
          onSelect={() => undefined}
        />
      </View>
    </PhoneFrame>
  );
}

function Reset() {
  return (
    <Text style={styles.rowDescription}>
      Set on this phone · <Text style={styles.reset}>Reset</Text>
    </Text>
  );
}

export const meta = {
  title: 'Native/Design/Settings',
  component: Settings,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Settings state="default" /> };
export const Light = { render: () => <Settings state="default" scheme="light" /> };
export const Changed = { render: () => <Settings state="changed" scheme="light" /> };
export const RevokeFailed = { render: () => <Settings state="revokeFailed" scheme="light" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    content: {
      gap: theme.spacing(8),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(6),
      paddingBottom: 120,
    },
    header: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
    title: { ...text('3xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    description: { ...text('lg', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.lg },
    section: { gap: theme.spacing(3) },
    sectionHead: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    sectionTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    sectionDescription: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    card: { padding: 0, overflow: 'hidden' },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3.5),
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    changed: {
      position: 'absolute',
      left: 0,
      top: theme.spacing(3.5),
      bottom: theme.spacing(3.5),
      width: 2,
      borderTopRightRadius: 2,
      borderBottomRightRadius: 2,
      backgroundColor: theme.colors.green,
    },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    rowDescription: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    status: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    statusText: text('sm', theme.colors.green),
    segments: { width: 190 },
    reset: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.medium },
    error: { ...text('sm', theme.colors.red), lineHeight: theme.lineHeightRelaxed.sm },
  };
});
