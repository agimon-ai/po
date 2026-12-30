import {
  ActivityIcon,
  Button,
  ChevronRightIcon,
  fontOf,
  InfoStrip,
  PoNativeProvider,
} from '@agimon-ai/po-native-components';
import { type TimelineEntry, SessionScreen } from '@agimon-ai/po-native-dashboard';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

const noop = () => {};
const ENTRIES: TimelineEntry[] = [
  { id: 'e1', role: 'user', text: 'Can you check why the pairing test fails?' },
  { id: 'e2', role: 'tool', toolName: 'bash', text: 'pnpm vitest run tests/pairing.test.ts\n1 failed, 12 passed' },
  { id: 'e3', role: 'assistant', text: 'The fixture expects revision 2 but the QR carries revision 3.' },
];
const ASK = {
  id: 'a1',
  title: 'Update the fixture?',
  body: 'Po wants to bump the expected revision to 3.',
  options: [
    { id: 'yes', label: 'Update' },
    { id: 'no', label: 'Not now' },
  ],
};

export const meta = {
  title: 'Native/Screens/Session',
  component: SessionScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

function WorkspaceHeaderPreview({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme} width={320} height={180}>
      {['Design', 'Platform reliability and release operations', undefined].map((workspace) => (
        <View key={workspace ?? 'standalone'} style={previewStyles.header}>
          <Button variant="ghost" size="icon" accessibilityLabel="Back" onPress={noop}>
            <View style={previewStyles.back}>
              <ChevronRightIcon color="hi" />
            </View>
          </Button>
          <View style={previewStyles.center}>
            <View style={previewStyles.row}>
              <View style={previewStyles.avatar}>
                <Text style={previewStyles.initial}>P</Text>
              </View>
              <Text style={previewStyles.title} numberOfLines={1}>
                Session
              </Text>
              {workspace ? (
                <Text accessibilityLabel={`Workspace: ${workspace}`} style={previewStyles.workspace} numberOfLines={1}>
                  {`· ${workspace}`}
                </Text>
              ) : null}
            </View>
            <View style={previewStyles.row}>
              <Text style={previewStyles.agent} numberOfLines={1}>
                Ponytail ·
              </Text>
              <Text style={previewStyles.meta} numberOfLines={1}>
                ready when you are
              </Text>
            </View>
          </View>
          <Button variant="ghost" size="icon" accessibilityLabel="Activity" onPress={noop}>
            <ActivityIcon color="hi" />
          </Button>
        </View>
      ))}
    </PhoneFrame>
  );
}

export const WorkspaceHeaderDark = { render: () => <WorkspaceHeaderPreview scheme="dark" /> };
export const WorkspaceHeaderLight = { render: () => <WorkspaceHeaderPreview scheme="light" /> };

const previewStyles = StyleSheet.create((theme) => {
  const meta = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
    flexShrink: 1,
  };
  return {
    header: {
      minHeight: 60,
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(4),
      gap: theme.spacing(2),
      backgroundColor: theme.colors.rail,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    center: { flex: 1, minWidth: 0, alignItems: 'center' },
    row: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', gap: theme.spacing(1.5) },
    back: { transform: [{ rotate: '180deg' }] },
    avatar: {
      width: 20,
      height: 20,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors['tint-green'],
    },
    initial: { ...meta, fontSize: theme.fontSize['2xs'], color: theme.colors.green },
    title: {
      ...meta,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    agent: { ...meta, color: theme.colors.hi },
    workspace: { ...meta, maxWidth: '60%' },
    meta,
  };
});
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <SessionScreen sessionId="s1" entries={ENTRIES} onSend={noop} />
    </PoNativeProvider>
  ),
};
export const Working = {
  render: () => (
    <PoNativeProvider>
      <SessionScreen
        sessionId="s1"

        entries={ENTRIES}

        onSend={noop}
        activity="Running tests"
      />
    </PoNativeProvider>
  ),
};
export const Asking = {
  render: () => (
    <PoNativeProvider>
      <SessionScreen
        sessionId="s1"

        entries={ENTRIES}

        onSend={noop}
        ask={ASK}
        onAnswer={noop}
      />
    </PoNativeProvider>
  ),
};
function Offline({ scheme }: { scheme: 'light' | 'dark' }) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <SessionScreen
          sessionId="s1"
          entries={ENTRIES}
          onSend={() => false}
          composer={{ initialText: 'Bump the fixture to revision 3' }}
          offline={{ onRestore: noop }}
        />
      </View>
    </PoNativeProvider>
  );
}
export const OfflineLight = { render: () => <Offline scheme="light" /> };
export const OfflineDark = { render: () => <Offline scheme="dark" /> };

/** 2026-10-18 09:41 local, so the times read the same on every render on this machine. */
const AT = new Date(2026, 9, 18, 9, 41).getTime();
const MINUTE = 60_000;
/** The web Timeline story's conversation, with the times, author and closing divider the journal records. */
const FULL: TimelineEntry[] = [
  { id: 'u1', role: 'user', text: 'Review the component stories before release.', timestamp: AT },
  {
    id: 'a1',
    role: 'assistant',
    text: 'I will check the **shared controls** first, then review each feature panel.',
    author: { name: 'Reviewer', initials: 'RE' },
    timestamp: AT + MINUTE,
  },
  {
    id: 't1',
    role: 'tool',
    toolName: 'bash',
    text: 'pnpm style-system check\nChecked 12 component stories.\nNo build errors.',
    timestamp: AT + 2 * MINUTE,
    payload: { running: false, isError: false },
  },
  {
    id: 't2',
    role: 'tool',
    toolName: 'bash',
    text: 'pnpm vitest run tests/stories.test.ts\n1 failed, 12 passed',
    timestamp: AT + 2 * MINUTE,
    payload: { running: false, isError: true },
  },
  {
    id: 'a2',
    role: 'assistant',
    text: '### Review results\n\nThe stories cover normal, empty, and error states.',
    author: { name: 'Reviewer', initials: 'RE' },
    timestamp: AT + 3 * MINUTE,
  },
  { id: 's1', role: 'settled', text: '', tools: 2, timestamp: AT + 3 * MINUTE },
  {
    id: 't3',
    role: 'tool',
    toolName: 'bash',
    text: 'pnpm build',
    timestamp: AT + 4 * MINUTE,
    payload: { running: true, isError: false },
  },
];
function Full({ scheme, entries = FULL }: { scheme: 'light' | 'dark'; entries?: TimelineEntry[] }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <SessionScreen sessionId="s1" entries={entries} onSend={noop} />
      </View>
    </PoNativeProvider>
  );
}
/** Every row kind the journal produces; the bash call has no plugin renderer, so it shows the generic card. */
export const ConversationDark = { render: () => <Full scheme="dark" /> };
export const ConversationLight = { render: () => <Full scheme="light" /> };

// Mirrors the web Timeline compaction targets using the existing native notice row.
const COMPACTION_STARTED: TimelineEntry[] = [
  {
    id: 'compaction-user',
    role: 'user',
    text: 'Review the component stories and check responsive spacing.',
    timestamp: AT,
  },
  {
    id: 'compaction-started',
    role: 'notice',
    text: 'Preparing to compact the conversation…',
    tone: 'info',
    timestamp: AT + MINUTE,
  },
];
const COMPACTION_COMPLETED: TimelineEntry[] = [
  ...COMPACTION_STARTED,
  {
    id: 'compaction-completed',
    role: 'notice',
    text: 'Conversation context compacted.',
    tone: 'info',
    timestamp: AT + 2 * MINUTE,
  },
];
const COMPACTION_ERROR: TimelineEntry[] = [
  ...COMPACTION_STARTED,
  {
    id: 'compaction-error',
    role: 'notice',
    text: 'Po autocompact summarization pass 1 failed: Provider unavailable',
    tone: 'error',
    timestamp: AT + 2 * MINUTE,
  },
];
export const CompactionStartedLight = { render: () => <Full scheme="light" entries={COMPACTION_STARTED} /> };
export const CompactionStartedDark = { render: () => <Full scheme="dark" entries={COMPACTION_STARTED} /> };
export const CompactionCompletedLight = { render: () => <Full scheme="light" entries={COMPACTION_COMPLETED} /> };
export const CompactionCompletedDark = { render: () => <Full scheme="dark" entries={COMPACTION_COMPLETED} /> };
export const CompactionErrorLight = { render: () => <Full scheme="light" entries={COMPACTION_ERROR} /> };
export const CompactionErrorDark = { render: () => <Full scheme="dark" entries={COMPACTION_ERROR} /> };

const INTERCOM: TimelineEntry[] = [
  { id: 'intercom-user', role: 'user', text: 'Check the shared loader too.', timestamp: AT },
  {
    id: 'intercom-session',
    role: 'assistant',
    author: { name: 'po-telemetry', initials: 'PT' },
    text: 'Known renderer issue tracked. No active builds from me; I am working on source checks only.',
    timestamp: AT + MINUTE,
  },
];
export const IntercomDark = { render: () => <Full scheme="dark" entries={INTERCOM} /> };
export const IntercomLight = { render: () => <Full scheme="light" entries={INTERCOM} /> };
// Deterministic workflow focus targets. Appearance approved 2026-10-19; the baseline images are in
// tmp/design-evidence/native-workflow-focus-2026-10-19. Real-device behavior is not covered by that approval.
function WorkflowFocusTarget({ state }: { state: 'parent' | 'step' | 'approval' | 'history' }) {
  const parent = state === 'parent';
  const history = state === 'history';
  const sessionId = parent ? 'workflow-parent' : 'workflow-step-a';
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <SessionScreen
          sessionId={sessionId}
          entries={parent ? [{ id: 'parent', role: 'assistant', text: 'Po is checking the pairing flow.' }] : ENTRIES}
          draft={parent ? 'Keep the change small' : 'Check the Android fixture too'}
          onDraftChange={noop}
          onSend={noop}
          readOnly={history}
          activity={state === 'step' ? 'Working...' : undefined}
          composer={{ running: state === 'step', onAbort: noop }}
          {...(state === 'approval' ? { ask: ASK, onAnswer: noop, onCancel: noop } : {})}
        />
      </View>
    </PoNativeProvider>
  );
}
export const WorkflowParent = { render: () => <WorkflowFocusTarget state="parent" /> };
export const WorkflowStep = { render: () => <WorkflowFocusTarget state="step" /> };
export const WorkflowApproval = { render: () => <WorkflowFocusTarget state="approval" /> };
export const WorkflowHistory = { render: () => <WorkflowFocusTarget state="history" /> };

// Embedded PNG, no host or network access. Existing conversation fixtures stay unchanged.
const AVATAR =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAvklEQVR42u3RMRGAMBBFwaijpkZE6qsRETmRgQ4qanT8m515Ct6Ob5caNywALMACLMACLMACDFiABViABViABRiwACsQ+F1TjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8DNLjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8LpuNQ4wYAEWYAEWYAEWYMACLMACLMACLMCABViJwMdZahxgwAIswAIswAIswIAFWIAFWIAFWIABC7AC+wHcDRCDtrTwhwAAAABJRU5ErkJggg==';
const AVATAR_ENTRIES: TimelineEntry[] = [
  {
    id: 'avatar',
    role: 'assistant',
    text: 'The recorded profile image.',
    author: { name: 'Bea', initials: 'BE', icon: AVATAR },
  },
  {
    id: 'missing-avatar',
    role: 'assistant',
    text: 'A profile without an image keeps its initials.',
    author: { name: 'Reviewer', initials: 'RE' },
  },
  {
    id: 'failed-avatar',
    role: 'assistant',
    text: 'An unreadable image falls back to initials.',
    author: { name: 'Ponytail', initials: 'PO', icon: 'data:image/png;base64,invalid' },
  },
];
export const AvatarsDark = { render: () => <Full scheme="dark" entries={AVATAR_ENTRIES} /> };
export const AvatarsLight = { render: () => <Full scheme="light" entries={AVATAR_ENTRIES} /> };

function ReadingAnchor({ scheme, revoked = false }: { scheme: DesignScheme; revoked?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      <SessionScreen sessionId="pairing-history" entries={ENTRIES} onSend={noop} readOnly={revoked} />
      {revoked ? (
        <InfoStrip message="Access to the workspace panel was removed. You can still read this conversation." />
      ) : (
        <InfoStrip
          message="Couldn’t load the latest messages. Your place is saved."
          actionLabel="Jump to latest"
          onAction={noop}
        />
      )}
    </PhoneFrame>
  );
}
export const JumpInFlightFailureAnchor = { render: () => <ReadingAnchor scheme="light" /> };
export const JumpInFlightFailureAnchorDark = { render: () => <ReadingAnchor scheme="dark" /> };
export const NativeFillFallbackRevoked = { render: () => <ReadingAnchor scheme="light" revoked /> };
export const NativeFillFallbackRevokedDark = { render: () => <ReadingAnchor scheme="dark" revoked /> };
