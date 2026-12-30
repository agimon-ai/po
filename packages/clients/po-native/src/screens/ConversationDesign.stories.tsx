/*
 * Design target for the phone conversation, matching the cockpit's "Dashboard design" mockup:
 * the same session, messages, subagent tool card and selection bar, laid out for one hand.
 * Mockup only: nothing here is wired, and runtime code never imports it.
 */
import {
  ActivityIcon,
  AlertIcon,
  ArrowRightIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MicIcon,
  PlusIcon,
  SendIcon,
  Spinner,
  StatusBadge,
  StopIcon,
} from '@agimon-ai/po-native-components';
import { ActivityPanel, CaptureTray } from '@agimon-ai/po-native-dashboard';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { DESIGN_CAPTURES } from './designCaptures';
import { type DesignScheme, PhoneFrame } from './designFrame';

type State = 'settled' | 'running' | 'error' | 'empty';

const AGENTS = [
  ['agiflow-dispatcher', 'Selects and launches Agiflow workflows'],
  ['po-developer', 'Implements a focused repository change'],
  ['po-reviewer', 'Reviews a scoped code change for defects'],
  ['po-tester', 'Designs and runs focused tests'],
] as const;

/**
 * The native stack header as iOS draws it: a custom back button (chevron only, no "Tabs" label, so the
 * session status keeps its room), the session, and the Activity sheet.
 */
function Header({ state }: { state: State }) {
  const status =
    state === 'running'
      ? 'running · 3m'
      : state === 'error'
        ? 'failed · the tool call errored'
        : state === 'empty'
          ? 'fresh session'
          : 'done · waiting for you';
  return (
    <View style={styles.header}>
      <View style={styles.glass}>
        <View style={styles.back}>
          <ChevronRightIcon size={20} color="hi" />
        </View>
      </View>
      <View style={styles.headerText}>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {state === 'empty' ? 'Untitled' : 'rail redesign'}
        </Text>
        <View style={styles.headerStatus}>
          {state === 'running' ? <Spinner size="small" color="yellow" /> : null}
          <Text style={styles.headerStatusText(state)} numberOfLines={1}>
            {status}
          </Text>
        </View>
      </View>
      <View style={styles.glass}>
        <ActivityIcon size={18} color={state === 'running' ? 'yellow' : 'hi'} accessibilityLabel="Activity" />
      </View>
    </View>
  );
}

function Notice({ tone = 'ok', children }: { tone?: 'ok' | 'error'; children: ReactNode }) {
  return (
    <View style={styles.notice}>
      <View style={styles.noticeMark(tone)}>
        {tone === 'ok' ? <CheckIcon size={12} color="on-selected" /> : <AlertIcon size={14} color="red" />}
      </View>
      <Text style={styles.noticeText(tone)}>{children}</Text>
    </View>
  );
}

function UserMessage({ time, children }: { time: string; children: ReactNode }) {
  return (
    <View style={styles.userRow}>
      <View style={styles.userBubble}>
        <Text style={styles.prose}>{children}</Text>
        <Text style={styles.time}>{time}</Text>
      </View>
    </View>
  );
}

function AgentMessage({ time, children }: { time?: string; children: ReactNode }) {
  return (
    <View style={styles.agent}>
      <View style={styles.agentHead}>
        <View style={styles.avatar}>
          <Text style={styles.initials}>PO</Text>
        </View>
        <Text style={styles.agentName}>Ponytail</Text>
        {time ? <Text style={styles.headTime}>{time}</Text> : null}
      </View>
      <Text style={styles.prose}>{children}</Text>
    </View>
  );
}

function Code({ children }: { children: string }) {
  return <Text style={styles.code}> {children} </Text>;
}

function Settled({ label }: { label: string }) {
  return (
    <View style={styles.settled} accessibilityRole="text">
      <View style={styles.rule} />
      <Text style={styles.settledText}>{label}</Text>
      <View style={styles.rule} />
    </View>
  );
}

function SubagentRows({ state }: { state: State }) {
  return (
    <View style={styles.agents}>
      {AGENTS.map(([name, description], index) => (
        <View key={name} style={styles.agentRow}>
          <View style={styles.agentRowText}>
            <Text style={styles.agentRowName}>{name}</Text>
            <Text style={styles.agentRowDescription} numberOfLines={1}>
              {description}
            </Text>
          </View>
          {state === 'error' && index === 2 ? (
            <StatusBadge tone="error">Not found</StatusBadge>
          ) : state === 'running' && index === 1 ? (
            <StatusBadge tone="running">Working</StatusBadge>
          ) : (
            <StatusBadge>plugin</StatusBadge>
          )}
        </View>
      ))}
      <View style={styles.agentsFoot}>
        <Text style={styles.agentsCount}>4 agents</Text>
        <View style={styles.link}>
          <Text style={styles.linkText}>Open subagents</Text>
          <ArrowRightIcon size={14} color="green" />
        </View>
      </View>
    </View>
  );
}

function Transcript({ state }: { state: State }) {
  if (state === 'empty') {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyTitle}>What shall we work on?</Text>
        <Text style={styles.emptyText}>
          {"Po works in this session's folder. Ask for a change, a review, or a question."}
        </Text>
      </View>
    );
  }
  const tone = state === 'running' ? 'running' : state === 'error' ? 'error' : 'ok';
  return (
    <ScrollView style={styles.flex} contentContainerStyle={styles.transcript}>
      {state === 'settled' ? <Notice>The agent finished its work and is waiting for you.</Notice> : null}
      <UserMessage time="10:22">run sub agent for me</UserMessage>
      <MessageItem tone={tone} expandable defaultExpanded>
        <MessageItemHeader title="subagent">agents</MessageItemHeader>
        <MessageItemBody>
          <SubagentRows state={state} />
        </MessageItemBody>
      </MessageItem>
      {state === 'error' ? (
        <Notice tone="error">
          po-reviewer is not installed in this workspace. Add it from Settings, then try again.
        </Notice>
      ) : null}
      {state === 'running' ? (
        <AgentMessage>
          Working with <Code>po-developer</Code> on the rail layout...
        </AgentMessage>
      ) : (
        <>
          <AgentMessage time="10:23">
            What would you like the subagent to do? Available agents: <Code>po-developer</Code> (implement),{' '}
            <Code>po-reviewer</Code> (review), <Code>po-tester</Code> (tests).
          </AgentMessage>
          <Settled label="Agent settled · 1 tool" />
          <UserMessage time="10:24">looking good mate</UserMessage>
          <MessageItem tone="ok" expandable>
            <MessageItemHeader title="subagent">· 2 calls</MessageItemHeader>
          </MessageItem>
        </>
      )}
    </ScrollView>
  );
}

/** One button for every session option, showing the mode; it opens the options sheet (Native/Design/Composer options). */
function OptionsButton() {
  return (
    <View style={styles.options} accessibilityRole="button" accessibilityLabel="Session options">
      <Text style={styles.optionsMode}>Copilot</Text>
      <ChevronDownIcon size={12} color="green" />
    </View>
  );
}

function Composer({ state, typing }: { state: State; typing?: boolean }) {
  const running = state === 'running';
  return (
    <View style={styles.dock}>
      {typing ? <CaptureTray captures={DESIGN_CAPTURES} onPaste={() => undefined} onRemove={() => undefined} /> : null}
      <View style={styles.composer}>
        {typing ? (
          <Text style={styles.typed}>Keep the rail at 240 and drop the badge</Text>
        ) : (
          <Text style={styles.placeholder}>
            {running ? 'Steer the run, or queue a reply...' : 'Ask anything · / commands · @ files'}
          </Text>
        )}
      </View>
      <View style={styles.composerRow}>
        <Button variant="ghost" size="icon-md" accessibilityLabel="Add to this message">
          <PlusIcon size={18} color="dim" />
        </Button>
        <OptionsButton />
        <View style={styles.flex} />
        {state === 'empty' || running ? null : (
          <Text style={styles.meter} numberOfLines={1}>
            3% · $0.04
          </Text>
        )}
        {/* The po-voice dictation action, so the row is drawn at its fullest. */}
        <Button variant="ghost" size="md" accessibilityLabel="Dictate a message">
          <MicIcon size={18} />
        </Button>
        {running ? (
          <Button variant="danger-outline" size="icon-md" accessibilityLabel="Abort the run">
            <StopIcon size={16} color="red" />
          </Button>
        ) : null}
        <Button variant="primary" size="md">
          <View style={styles.send}>
            <SendIcon size={14} color="on-selected" />
            <Text style={styles.sendText}>{running ? 'Steer' : 'Send'}</Text>
          </View>
        </Button>
      </View>
    </View>
  );
}

function Conversation({ state, scheme, typing }: { state: State; scheme?: DesignScheme; typing?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <Header state={state} />
        <Transcript state={state} />
        {state === 'running' ? <ActivityPanel status="Working with po-developer on the rail layout" /> : null}
        <Composer state={state} typing={typing} />
      </View>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Conversation',
  component: Conversation,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Conversation state="settled" /> };
export const Light = { render: () => <Conversation state="settled" scheme="light" /> };
export const Running = { render: () => <Conversation state="running" scheme="light" /> };
export const Failed = { render: () => <Conversation state="error" scheme="light" /> };
export const Empty = { render: () => <Conversation state="empty" scheme="light" /> };
/** Typing during a run with three images staged and one more on the clipboard: the fullest dock. The iOS keyboard is not drawn. */
export const Typing = { render: () => <Conversation state="running" scheme="light" typing /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg' | '2xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(3),
      paddingBottom: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.rail,
    },
    glass: {
      width: 44,
      height: 44,
      borderRadius: 22,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors.panel,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
    },
    back: { transform: [{ rotate: '180deg' }] },
    headerText: { flex: 1, alignItems: 'center', gap: 2 },
    headerTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    headerStatus: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    headerStatusText: (state: State) =>
      text('sm', state === 'running' ? theme.colors.yellow : state === 'error' ? theme.colors.red : theme.colors.dim),
    transcript: { gap: theme.spacing(5), padding: theme.spacing(4), paddingBottom: theme.spacing(6) },
    notice: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2.5) },
    noticeMark: (tone: 'ok' | 'error') => ({
      width: 20,
      height: 20,
      borderRadius: 10,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: tone === 'ok' ? theme.colors.green : theme.colors['tint-red'],
    }),
    noticeText: (tone: 'ok' | 'error') => ({
      ...text('sm', tone === 'ok' ? theme.colors.dim : theme.colors.red),
      flex: 1,
    }),
    userRow: { alignItems: 'flex-end' },
    userBubble: {
      maxWidth: '82%',
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
      borderRadius: 18,
      borderBottomRightRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.rail,
    },
    prose: { ...text('lg', theme.colors.text), lineHeight: theme.lineHeightRelaxed.lg },
    time: { ...text('xs', theme.colors.dim), alignSelf: 'flex-end' },
    agent: { gap: theme.spacing(2) },
    agentHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    avatar: {
      width: 26,
      height: 26,
      borderRadius: 13,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    initials: { ...text('xs', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    headTime: text('xs', theme.colors.dim),
    link: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    linkText: { ...text('base', theme.colors.green), fontWeight: theme.fontWeight.medium },
    agentName: { ...text('sm', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    code: {
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.base,
      color: theme.colors.green,
      backgroundColor: theme.colors['tint-green'],
    },
    settled: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border },
    settledText: text('sm', theme.colors.dim),
    agents: { gap: theme.spacing(1) },
    agentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingVertical: theme.spacing(1.5),
    },
    agentRowText: { flex: 1, minWidth: 0 },
    agentRowName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    agentRowDescription: text('sm', theme.colors.dim),
    agentsFoot: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingTop: theme.spacing(2),
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors['border-soft'],
    },
    agentsCount: text('sm', theme.colors.dim),
    empty: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: theme.spacing(3),
      padding: theme.spacing(8),
    },
    emptyTitle: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    emptyText: { ...text('base', theme.colors.dim), textAlign: 'center' },
    dock: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(8),
      backgroundColor: theme.colors.bg,
    },
    composer: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(3),
      paddingBottom: theme.spacing(2),
      borderRadius: 22,
      borderWidth: 1,
      // Like the cockpit composer: an outline, no fill.
      borderColor: theme.colors.border,
    },
    placeholder: { ...text('lg', theme.colors.dim), paddingHorizontal: theme.spacing(1) },
    typed: { ...text('lg', theme.colors.text), paddingHorizontal: theme.spacing(1) },
    composerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    send: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    sendText: { ...text('base', theme.colors['on-selected']), fontWeight: theme.fontWeight.semibold },
    options: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      height: 32,
      maxWidth: 170,
      flexShrink: 1,
      paddingHorizontal: theme.spacing(3),
      borderRadius: 16,
      backgroundColor: theme.colors['tint-green'],
    },
    optionsMode: { ...text('base', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    meter: text('sm', theme.colors.dim),
  };
});
