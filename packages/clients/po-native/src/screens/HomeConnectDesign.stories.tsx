/*
 * Design target: Home before this phone is connected. The pairing screen folds into Home, so the
 * app opens on the same tabbed layout whether or not it has a computer yet. Mockup only.
 */
import {
  AlertIcon,
  Button,
  CheckIcon,
  fontOf,
  GearIcon,
  HomeIcon,
  Input,
  Label,
  MessageIcon,
  Panel,
  SectionLabel,
  Spinner,
} from '@agimon-ai/po-native-components';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TabBar } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';

type State = 'ready' | 'waiting' | 'failed';

/** The camera preview as it sits before permission: a framed square with the scan corners. */
function Viewfinder() {
  return (
    <View style={styles.viewfinder}>
      {(['tl', 'tr', 'bl', 'br'] as const).map((corner) => (
        <View key={corner} style={styles.corner(corner)} />
      ))}
      <Text style={styles.viewfinderText}>Point the camera at the code</Text>
    </View>
  );
}

export function ConnectCard({ state }: { state: State }) {
  if (state === 'waiting') {
    return (
      <Panel style={styles.card}>
        <View style={styles.waiting}>
          <Spinner size="large" color="green" />
          <Text style={styles.cardTitle}>Approve this phone on your computer</Text>
          <Text style={styles.body}>
            Po is asking on your computer whether this iPhone may connect. It finishes here once you approve.
          </Text>
          <Button variant="ghost" size="md">
            Cancel
          </Button>
        </View>
      </Panel>
    );
  }
  return (
    <Panel style={styles.card}>
      <Viewfinder />
      <Button variant="primary" size="lg">
        Scan the code
      </Button>
      <View style={styles.or}>
        <View style={styles.rule} />
        <Text style={styles.meta}>or paste the link</Text>
        <View style={styles.rule} />
      </View>
      <View style={styles.field}>
        <Label>Pairing link</Label>
        <View style={styles.inputRow}>
          <Input
            style={styles.input}
            placeholder="https://..."
            value={state === 'failed' ? 'https://po-host.example.test/pair#c=...' : undefined}
            invalid={state === 'failed'}
          />
          <Button variant="outline" size="md">
            Connect
          </Button>
        </View>
        {state === 'failed' ? (
          <View style={styles.error}>
            <AlertIcon size={14} color="red" />
            <Text style={styles.errorText}>That code has expired. Show a new code on your computer and try again.</Text>
          </View>
        ) : null}
      </View>
    </Panel>
  );
}

function Step({ title, description, done }: { title: string; description: string; done: boolean }) {
  return (
    <View style={styles.step}>
      <View style={[styles.check, done && styles.checkDone]}>{done ? <CheckIcon size={14} color="bg" /> : null}</View>
      <View style={styles.stepText}>
        <Text style={styles.stepTitle}>{title}</Text>
        <Text style={styles.meta}>{description}</Text>
      </View>
    </View>
  );
}

function HomeConnect({ state, scheme }: { state: State; scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              Home
            </Text>
            <Text style={styles.summary}>Connect this phone to Po on your computer to get started.</Text>
          </View>
          <View style={styles.section}>
            <SectionLabel>Connect to Po</SectionLabel>
            <Text style={styles.hint}>
              On your computer, open Remote access in Po and choose "Turn on and show the code".
            </Text>
            <ConnectCard state={state} />
          </View>
          <View style={styles.section}>
            <SectionLabel>Getting started</SectionLabel>
            <Panel style={styles.steps}>
              <Step title="Pair this phone" description="Scan the code or paste the link above." done={false} />
              <Step title="Start your first session" description="Start one in Po on your computer." done={false} />
              <Step title="Send Po a message from here" description="Open a session and reply." done={false} />
            </Panel>
          </View>
        </ScrollView>
        <TabBar
          items={[
            { key: 'home', label: 'Home', Icon: HomeIcon },
            { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
            { key: 'settings', label: 'Settings', Icon: GearIcon },
          ]}
          activeKey="home"
          onSelect={() => undefined}
        />
      </View>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Home connect',
  component: HomeConnect,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <HomeConnect state="ready" scheme="light" /> };
export const Dark = { render: () => <HomeConnect state="ready" /> };
export const Waiting = { render: () => <HomeConnect state="waiting" scheme="light" /> };
export const Failed = { render: () => <HomeConnect state="failed" scheme="light" /> };

const CORNER = 28;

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
      gap: theme.spacing(7),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(6),
      paddingBottom: 120,
    },
    header: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
    title: { ...text('3xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    summary: { ...text('lg', theme.colors.text), lineHeight: theme.lineHeightRelaxed.lg },
    section: { gap: theme.spacing(2) },
    hint: {
      ...text('sm', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.sm,
      paddingHorizontal: theme.spacing(1),
    },
    card: { gap: theme.spacing(4), padding: theme.spacing(4) },
    viewfinder: {
      height: 180,
      borderRadius: theme.borderRadius.lg,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors.deep,
    },
    corner: (corner: 'tl' | 'tr' | 'bl' | 'br') => ({
      position: 'absolute',
      width: CORNER,
      height: CORNER,
      borderColor: theme.colors.green,
      ...(corner[0] === 't' ? { top: 24, borderTopWidth: 3 } : { bottom: 24, borderBottomWidth: 3 }),
      ...(corner[1] === 'l' ? { left: 88, borderLeftWidth: 3 } : { right: 88, borderRightWidth: 3 }),
      borderRadius: 4,
    }),
    viewfinderText: text('sm', theme.colors.dim),
    or: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border },
    meta: text('sm', theme.colors.dim),
    field: { gap: theme.spacing(2) },
    inputRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    input: { flex: 1 },
    error: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(1.5) },
    errorText: { ...text('sm', theme.colors.red), flex: 1, lineHeight: theme.lineHeightRelaxed.sm },
    waiting: { alignItems: 'center', gap: theme.spacing(3), paddingVertical: theme.spacing(4) },
    cardTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    body: { ...text('base', theme.colors.dim), textAlign: 'center', lineHeight: theme.lineHeightRelaxed.base },
    steps: { padding: 0 },
    step: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
    },
    check: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1.5,
      borderColor: theme.colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkDone: { backgroundColor: theme.colors.green, borderColor: theme.colors.green },
    stepText: { flex: 1, gap: 2 },
    stepTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
  };
});
