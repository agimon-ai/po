/*
 * Design target: what happens when you pick something in Activity, as a four-step filmstrip.
 * The cockpit opens a group's temporary tab beside Conversation; the phone pushes that panel as
 * a screen instead, and a group's "Launch ..." opens a bottom sheet. Mockup only.
 * Render wide: `--width 1800 --height 980`.
 */
import {
  ActivityIcon,
  ArrowRightIcon,
  Button,
  ChevronRightIcon,
  Dot,
  fontOf,
  PlayCircleIcon,
  PlusIcon,
  PoNativeProvider,
  SendIcon,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

type Scheme = 'light' | 'dark';

function Header({
  title,
  subtitle,
  back,
  right,
}: {
  title: string;
  subtitle?: string;
  back?: boolean;
  right?: ReactNode;
}) {
  return (
    <View style={styles.header}>
      <View style={[styles.glass, !back && styles.hidden]}>
        <View style={styles.flip}>
          <ChevronRightIcon size={20} color="hi" />
        </View>
      </View>
      <View style={styles.headerText}>
        <Text style={styles.headerTitle}>{title}</Text>
        {subtitle ? <Text style={styles.headerSubtitle}>{subtitle}</Text> : null}
      </View>
      {right ?? <View style={[styles.glass, styles.hidden]} />}
    </View>
  );
}

function Composer({ placeholder }: { placeholder: string }) {
  return (
    <View style={styles.dock}>
      <View style={styles.composer}>
        <Text style={styles.placeholder}>{placeholder}</Text>
        <View style={styles.row}>
          <PlusIcon size={18} color="dim" />
          <View style={styles.flex} />
          <View style={styles.send}>
            <SendIcon size={14} color="on-selected" />
            <Text style={styles.sendText}>Send</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

/** A jade ring marking what the person taps next. */
function Tap({ children, round = false }: { children: ReactNode; round?: boolean }) {
  return <View style={styles.tap(round)}>{children}</View>;
}

function ConversationStep() {
  return (
    <View style={styles.screen}>
      <Header
        title="rail redesign"
        subtitle="done · waiting for you"
        back
        right={
          <Tap round>
            <View style={styles.glass}>
              <ActivityIcon size={18} color="hi" />
            </View>
          </Tap>
        }
      />
      <View style={styles.transcript}>
        <View style={styles.bubble}>
          <Text style={styles.prose}>start the dev server and keep it running</Text>
        </View>
        <Text style={styles.prose}>
          The dev server is running as a runner, so it keeps going after this turn. Open Activity to see it.
        </Text>
      </View>
      <Composer placeholder="Ask anything · / commands · @ files" />
    </View>
  );
}

function ActivityStep() {
  return (
    <View style={[styles.screen, styles.dimmed]}>
      <View style={styles.peek}>
        <Text style={styles.peekText}>rail redesign</Text>
      </View>
      <View style={styles.sheet}>
        <View style={styles.grabber} />
        <View style={styles.tabs}>
          <Text style={styles.tabOn}>Activity</Text>
          <Text style={styles.tabOff}>Context</Text>
        </View>
        <View style={styles.cards}>
          <View style={styles.card}>
            <UsersIcon size={20} color="dim" />
            <View style={styles.cardBody}>
              <Text style={styles.cardName}>Agents</Text>
              <Text style={styles.meta}>Idle</Text>
            </View>
            <ChevronRightIcon size={16} color="faint" />
          </View>
          <Tap>
            <View style={[styles.card, styles.cardPressed]}>
              <PlayCircleIcon size={20} color="yellow" />
              <View style={styles.cardBody}>
                <Text style={styles.cardName}>Runners</Text>
                <View style={styles.row}>
                  <Text style={styles.busy}>1 running</Text>
                  <Text style={styles.link}>Launch a runner</Text>
                  <ArrowRightIcon size={14} color="green" />
                </View>
              </View>
              <ChevronRightIcon size={16} color="faint" />
            </View>
          </Tap>
        </View>
      </View>
    </View>
  );
}

function RunnerRow({ name, detail, tone }: { name: string; detail: string; tone: 'yellow' | 'green' }) {
  return (
    <View style={styles.runner}>
      <Dot tone={tone} pulse={tone === 'yellow'} />
      <View style={styles.cardBody}>
        <Text style={styles.runnerName}>{name}</Text>
        <Text style={styles.meta}>{detail}</Text>
      </View>
      <ChevronRightIcon size={16} color="faint" />
    </View>
  );
}

function RunnersStep({ launching = false }: { launching?: boolean }) {
  return (
    <View style={styles.screen}>
      <Header
        title="Runners"
        subtitle="rail redesign"
        back
        right={
          launching ? undefined : (
            <Tap round>
              <View style={styles.glass}>
                <PlusIcon size={18} color="hi" />
              </View>
            </Tap>
          )
        }
      />
      <View style={styles.runners}>
        <RunnerRow name="pnpm dev" detail="running · 4m · port 5173" tone="yellow" />
        <RunnerRow name="storybook" detail="ready · port 6006" tone="green" />
      </View>
      <View style={styles.flex} />
      <Composer placeholder="Ask Po about these runners..." />
      {launching ? (
        <View style={styles.overlay}>
          <View style={styles.launchSheet}>
            <View style={styles.grabber} />
            <Text style={styles.sheetTitle}>Launch a runner</Text>
            <View style={styles.segments}>
              <Text style={styles.segmentOn}>Run command</Text>
              <Text style={styles.segmentOff}>Start shell</Text>
            </View>
            <View style={styles.field}>
              <Text style={styles.fieldLabel}>Command</Text>
              <View style={styles.input}>
                <Text style={styles.inputText}>pnpm test --watch</Text>
              </View>
              <Text style={styles.meta}>Runs in rail redesign's folder and keeps going after this turn.</Text>
            </View>
            <Button variant="primary" size="lg">
              Launch
            </Button>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const STEPS: readonly { title: string; caption: string; screen: ReactNode }[] = [
  { title: '1. Tap Activity', caption: 'In the conversation header.', screen: <ConversationStep /> },
  {
    title: '2. Tap a group',
    caption: 'Activity is a sheet. Tapping a group closes it and opens that group.',
    screen: <ActivityStep />,
  },
  {
    title: '3. The group slides in',
    caption: 'Pushed like any iOS screen: back or swipe right returns to the conversation. The composer stays.',
    screen: <RunnersStep />,
  },
  {
    title: '4. Launch opens a sheet',
    caption: '"Launch a runner" (or +) asks in a bottom sheet, then the new runner joins the list.',
    screen: <RunnersStep launching />,
  },
];

function Flow({ scheme }: { scheme: Scheme }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.strip}>
        {STEPS.map((step, index) => (
          <View key={step.title} style={styles.stepRow}>
            <View style={styles.step}>
              <Text style={styles.stepTitle}>{step.title}</Text>
              <Text style={styles.stepCaption}>{step.caption}</Text>
              <View style={styles.phone}>{step.screen}</View>
            </View>
            {index < STEPS.length - 1 ? (
              <View style={styles.arrow}>
                <ArrowRightIcon size={24} color="faint" />
              </View>
            ) : null}
          </View>
        ))}
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Design/Action flow',
  component: Flow,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Flow scheme="light" /> };
export const Dark = { render: () => <Flow scheme="dark" /> };

const PHONE_WIDTH = 360;
const PHONE_HEIGHT = 760;

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  const glass = {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    backgroundColor: theme.colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  };
  return {
    flex: { flex: 1 },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    strip: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      padding: theme.spacing(8),
      backgroundColor: theme.colors.deep,
    },
    stepRow: { flexDirection: 'row', alignItems: 'center' },
    step: { width: PHONE_WIDTH, gap: theme.spacing(2) },
    stepTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    stepCaption: { ...text('sm', theme.colors.dim), minHeight: 40, lineHeight: theme.lineHeightRelaxed.sm },
    arrow: { width: 48, alignItems: 'center', paddingTop: 80 },
    phone: {
      width: PHONE_WIDTH,
      height: PHONE_HEIGHT,
      marginTop: theme.spacing(2),
      borderRadius: 40,
      borderWidth: 6,
      borderColor: theme.colors.border,
      overflow: 'hidden',
    },
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    dimmed: { backgroundColor: theme.colors.deep },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(8),
      paddingBottom: theme.spacing(3),
      backgroundColor: theme.colors.rail,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    glass,
    hidden: { opacity: 0 },
    flip: { transform: [{ rotate: '180deg' }] },
    headerText: { flex: 1, alignItems: 'center' },
    headerTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    headerSubtitle: text('sm', theme.colors.dim),
    tap: (round: boolean) => ({
      borderRadius: round ? 26 : theme.borderRadius.lg + 4,
      borderWidth: 2,
      borderColor: theme.colors.green,
      padding: 3,
    }),
    transcript: { flex: 1, gap: theme.spacing(4), padding: theme.spacing(4) },
    bubble: {
      alignSelf: 'flex-end',
      maxWidth: '82%',
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
      borderRadius: 18,
      borderBottomRightRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.rail,
    },
    prose: { ...text('lg', theme.colors.text), lineHeight: theme.lineHeightRelaxed.lg },
    dock: { paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(7), paddingTop: theme.spacing(2) },
    composer: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    placeholder: text('lg', theme.colors.dim),
    send: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1.5),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.green,
    },
    sendText: { ...text('base', theme.colors['on-selected']), fontWeight: theme.fontWeight.semibold },
    peek: { height: 72, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: theme.spacing(3) },
    peekText: { ...text('lg', theme.colors.dim), fontWeight: theme.fontWeight.semibold },
    sheet: {
      flex: 1,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.rail,
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      marginTop: theme.spacing(2),
      backgroundColor: theme.colors.border,
    },
    tabs: {
      flexDirection: 'row',
      gap: theme.spacing(6),
      paddingHorizontal: theme.spacing(5),
      paddingTop: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    tabOn: {
      ...text('base', theme.colors.hi),
      fontWeight: theme.fontWeight.semibold,
      paddingBottom: theme.spacing(3),
      borderBottomWidth: 2,
      borderBottomColor: theme.colors.green,
    },
    tabOff: { ...text('base', theme.colors.text), paddingBottom: theme.spacing(3) },
    cards: { gap: theme.spacing(3), padding: theme.spacing(4) },
    card: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: theme.spacing(3),
      padding: theme.spacing(3.5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
    },
    cardPressed: { backgroundColor: theme.colors.panel },
    cardBody: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    cardName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    meta: text('sm', theme.colors.dim),
    busy: text('sm', theme.colors.yellow),
    link: { ...text('base', theme.colors.green), fontWeight: theme.fontWeight.medium, marginLeft: theme.spacing(2) },
    runners: { padding: theme.spacing(4), gap: theme.spacing(1) },
    runner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingVertical: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    runnerName: {
      ...text('base', theme.colors.hi),
      fontWeight: theme.fontWeight.semibold,
      fontFamily: fontOf(theme.fontFamily.mono),
    },
    overlay: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      justifyContent: 'flex-end',
      backgroundColor: 'rgba(0,0,0,0.35)',
    },
    launchSheet: {
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(5),
      paddingBottom: theme.spacing(9),
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      backgroundColor: theme.colors.bg,
    },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    segments: {
      flexDirection: 'row',
      padding: 3,
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.rail,
    },
    segmentOn: {
      ...text('base', theme.colors.green),
      flex: 1,
      textAlign: 'center',
      paddingVertical: theme.spacing(1.5),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors['tint-green'],
      fontWeight: theme.fontWeight.semibold,
    },
    segmentOff: {
      ...text('base', theme.colors.text),
      flex: 1,
      textAlign: 'center',
      paddingVertical: theme.spacing(1.5),
    },
    field: { gap: theme.spacing(1.5) },
    fieldLabel: { ...text('sm', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    input: {
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    inputText: { ...text('base', theme.colors.hi), fontFamily: fontOf(theme.fontFamily.mono) },
  };
});
