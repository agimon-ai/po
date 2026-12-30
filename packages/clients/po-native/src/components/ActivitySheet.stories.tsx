import { defineNativePlugin, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  ChevronRightIcon,
  Dot,
  type DotTone,
  fontOf,
  PlayIcon,
  PoNativeProvider,
  SheetBody,
  SheetDescription,
} from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { HOST_SLOTS, installWebPlugins, resetWebPlugins, sessionStoreFor } from '@agimon-ai/po-web-dashboard/core';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ActivityLoadState } from '../app/liveRuntime';
import { type DesignScheme, PhoneFrame } from '../screens/designFrame';
import { ActivitySheet } from './ActivitySheet';

const noop = () => {};

export const meta = {
  title: 'Native/Components/ActivitySheet',
  component: ActivitySheet,
  tags: ['style-system', 'native'],
};

export default meta;

function StoryDockPanel({ appendComposerDraft }: WebPluginSlotProps) {
  return (
    <SheetBody>
      <SheetDescription>The contributing package owns this face.</SheetDescription>
      <Button variant="outline" onPress={() => appendComposerDraft('Review the overview.')}>
        Add to draft
      </Button>
    </SheetBody>
  );
}

const STORY_PLUGIN = defineNativePlugin({
  id: 'story-dock',
  dockFaces: [{ id: 'overview', label: 'Overview', requiredMode: 'review', panel: StoryDockPanel }],
});

function Open({
  scheme,
  contributed = false,
  modeActive = true,
}: {
  scheme: 'light' | 'dark';
  contributed?: boolean;
  modeActive?: boolean;
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  resetWebPlugins();
  if (contributed) installWebPlugins([STORY_PLUGIN]);
  const slotProps = { ...nativeSlotProps('s1', {}, noop), activeModes: modeActive ? ['review'] : [] };
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <ActivitySheet sessionId="s1" open onOpenChange={noop} slotProps={slotProps} />
      </View>
    </PoNativeProvider>
  );
}

function StoryBareFill({ detail, active }: { detail: string; active?: boolean }) {
  return (
    <View style={bareStyles.card}>
      <View style={bareStyles.head}>
        <PlayIcon size={20} color="hi" />
        <Text style={bareStyles.title}>Voice</Text>
        <ChevronRightIcon size={16} color="faint" />
      </View>
      <Text style={bareStyles.detail(Boolean(active))}>{detail}</Text>
    </View>
  );
}

const bareStyles = StyleSheet.create((theme) => ({
  card: {
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    flex: 1,
  },
  detail: (active: boolean) => ({
    paddingLeft: 20 + theme.spacing(3),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: active ? theme.colors.yellow : theme.colors.dim,
  }),
}));

const STORY_GROUPS_PLUGIN = defineNativePlugin({
  id: 'story-groups',
  activityGroups: [
    { name: 'agents', label: 'Agents', statusKey: 'agents', keys: 'agents', marksBackgroundWork: false },
    { name: 'artifacts', label: 'Artifacts', statusKey: 'artifacts', keys: 'artifacts', marksBackgroundWork: false },
    { name: 'runners', label: 'Runners', statusKey: 'runners', keys: 'runners', marksBackgroundWork: false },
    { name: 'git', label: 'Git', statusKey: 'git', keys: 'git', marksBackgroundWork: false },
    { name: 'workflows', label: 'Workflows', statusKey: 'workflows', keys: 'workflows', marksBackgroundWork: false },
  ],
});

const BARE_FILL_ACTIVE_PLUGIN = defineNativePlugin({
  id: 'story-voice-active',
  fills: [
    {
      slot: HOST_SLOTS.activity,
      id: 'voice-row',
      component: () => <StoryBareFill detail="Listening in session" active />,
    },
  ],
});

const BARE_FILL_IDLE_PLUGIN = defineNativePlugin({
  id: 'story-voice-idle',
  fills: [
    {
      slot: HOST_SLOTS.activity,
      id: 'voice-row',
      component: () => <StoryBareFill detail="Ready to listen" />,
    },
  ],
});

function Scenario({
  sessionId,
  statuses = {},
  plugins = [],
  load,
}: {
  sessionId: string;
  statuses?: Record<string, string>;
  plugins?: readonly ReturnType<typeof defineNativePlugin>[];
  load?: ActivityLoadState;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('dark');
  resetWebPlugins();
  if (plugins.length > 0) installWebPlugins(plugins);
  sessionStoreFor(sessionId).setState((state) => ({ ...state, statuses }));
  const slotProps = nativeSlotProps(sessionId, {}, noop);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <ActivitySheet
          sessionId={sessionId}
          open
          onOpenChange={noop}
          slotProps={slotProps}
          load={load}
          onRetry={noop}
        />
      </View>
    </PoNativeProvider>
  );
}

export const OpenLight = { render: () => <Open scheme="light" /> };
export const OpenDark = { render: () => <Open scheme="dark" /> };
export const ContributedLight = { render: () => <Open scheme="light" contributed /> };
export const ContributedDark = { render: () => <Open scheme="dark" contributed /> };
export const RequiredModeInactive = { render: () => <Open scheme="light" contributed modeActive={false} /> };
export const PartialError = {
  render: () => (
    <Scenario
      sessionId="s-partial-error"
      plugins={[STORY_GROUPS_PLUGIN]}
      statuses={{ agents: 'Idle', artifacts: 'No artifacts yet', runners: 'Idle', git: 'main', workflows: 'Idle' }}
      load={{ loading: false, error: 'Activity failed to load.' }}
    />
  ),
};
export const BareFillsError = {
  render: () => (
    <Scenario
      sessionId="s-bare-error"
      plugins={[BARE_FILL_ACTIVE_PLUGIN]}
      load={{ loading: false, error: 'Activity failed to load.' }}
    />
  ),
};
export const RefreshingWithContent = {
  render: () => (
    <Scenario
      sessionId="s-refreshing"
      plugins={[STORY_GROUPS_PLUGIN]}
      statuses={{ agents: 'Idle', artifacts: 'No artifacts yet', runners: 'Idle', git: 'main', workflows: 'Idle' }}
      load={{ loading: true }}
    />
  ),
};
export const EmptyWithBareFills = {
  render: () => <Scenario sessionId="s-empty-bare" plugins={[BARE_FILL_IDLE_PLUGIN]} />,
};

/* Step 2 target mockups: ActivitySheet with busy Runners/Agents and separated Live Voice states. */

type VoiceSheetMode = 'live-active' | 'live-connecting' | 'other-session';

function StoryVoiceCard({
  mode,
  scheme = 'dark',
  fontScale = 1,
}: {
  mode: VoiceSheetMode;
  scheme?: DesignScheme;
  fontScale?: number;
}) {
  const theme = NATIVE_THEMES[scheme];
  const scaled = (size: 'sm' | 'base') =>
    fontScale !== 1
      ? { fontSize: theme.fontSize[size] * fontScale, lineHeight: theme.lineHeight[size] * fontScale }
      : undefined;
  const config: Record<
    VoiceSheetMode,
    {
      title: string;
      tone: DotTone;
      badge: string;
      detail: string;
      caption?: string;
      primary: string;
      secondary?: string;
    }
  > = {
    'live-active': {
      title: 'Live · Listening',
      tone: 'green',
      badge: 'This session',
      detail: 'Audio connected and bound to this session.',
      caption: 'Run the focused native tests and summarize any failures.',
      primary: 'Mute',
      secondary: 'End Live',
    },
    'live-connecting': {
      title: 'Live · Connecting',
      tone: 'yellow',
      badge: 'Connecting',
      detail: 'Waiting for audio and session acknowledgement.',
      primary: 'Cancel',
    },
    'other-session': {
      title: 'Live in Release notes',
      tone: 'magenta',
      badge: 'Other session',
      detail: 'Navigating here does not move Live. Captions stay scoped to Release notes.',
      primary: 'Move Live here',
      secondary: 'End Live',
    },
  };
  const item = config[mode];
  return (
    <View style={voiceSheetStyles.card}>
      <View style={voiceSheetStyles.head}>
        <Dot tone={item.tone} pulse={mode === 'live-active'} />
        <Text style={[voiceSheetStyles.title, scaled('base')]}>{item.title}</Text>
        <Badge size="xs" tone={item.tone === 'magenta' ? 'magenta' : item.tone === 'yellow' ? 'yellow' : 'green'}>
          {item.badge}
        </Badge>
      </View>
      <Text style={[voiceSheetStyles.detail, scaled('sm')]}>{item.detail}</Text>
      {item.caption ? <Text style={[voiceSheetStyles.caption, scaled('sm')]}>{item.caption}</Text> : null}
      <View style={voiceSheetStyles.actions}>
        <Button
          variant={mode === 'other-session' ? 'primary' : 'outline'}
          size="sm"
          onPress={noop}
          style={voiceSheetStyles.actionButton}
        >
          {item.primary}
        </Button>
        {item.secondary ? (
          <Button variant="ghost" size="sm" onPress={noop} style={voiceSheetStyles.actionButton}>
            {item.secondary}
          </Button>
        ) : null}
      </View>
    </View>
  );
}

const voiceSheetStyles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    card: {
      gap: theme.spacing(2),
      padding: theme.spacing(3.5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
      marginTop: theme.spacing(2),
    },
    head: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    title: {
      flex: 1,
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    detail: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    caption: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.text,
      paddingLeft: theme.spacing(2.5),
      borderLeftWidth: 2,
      borderLeftColor: theme.colors.cyan,
    },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
    actionButton: { minHeight: 44 },
  };
});

function makeVoicePlugin(mode: VoiceSheetMode, scheme?: DesignScheme, fontScale?: number) {
  return defineNativePlugin({
    id: 'story-voice-' + mode,
    fills: [
      {
        slot: HOST_SLOTS.activity,
        id: 'voice-live-card',
        component: () => <StoryVoiceCard mode={mode} scheme={scheme} fontScale={fontScale} />,
      },
    ],
  });
}

const VOICE_ACTIVE_PLUGIN = makeVoicePlugin('live-active');
const VOICE_CONNECTING_PLUGIN = makeVoicePlugin('live-connecting');
const VOICE_OTHER_SESSION_PLUGIN = makeVoicePlugin('other-session');

function VoiceScenario({
  sessionId,
  scheme,
  plugin,
  width = 402,
  height = 852,
  fontScale,
}: {
  sessionId: string;
  scheme: DesignScheme;
  plugin: ReturnType<typeof defineNativePlugin>;
  width?: number;
  height?: number;
  fontScale?: number;
}) {
  const activePlugin = fontScale !== undefined ? makeVoicePlugin('live-active', scheme, fontScale) : plugin;
  resetWebPlugins();
  installWebPlugins([STORY_GROUPS_PLUGIN, activePlugin]);
  sessionStoreFor(sessionId).setState((state) => ({
    ...state,
    statuses: {
      agents: '2 working',
      artifacts: '3 files updated',
      runners: '3 active',
      git: 'main · 4 changed',
      workflows: 'Tests running',
    },
  }));
  const slotProps = nativeSlotProps(sessionId, {}, noop);
  return (
    <PhoneFrame scheme={scheme} width={width} height={height}>
      <ActivitySheet sessionId={sessionId} open onOpenChange={noop} slotProps={slotProps} />
    </PhoneFrame>
  );
}

export const VoiceLiveActiveLight = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-active-light" scheme="light" plugin={VOICE_ACTIVE_PLUGIN} />,
};
export const VoiceLiveActiveDark = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-active-dark" scheme="dark" plugin={VOICE_ACTIVE_PLUGIN} />,
};
export const VoiceLiveConnectingLight = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-conn-light" scheme="light" plugin={VOICE_CONNECTING_PLUGIN} />,
};
export const VoiceLiveConnectingDark = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-conn-dark" scheme="dark" plugin={VOICE_CONNECTING_PLUGIN} />,
};
export const VoiceOtherSessionLight = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-other-light" scheme="light" plugin={VOICE_OTHER_SESSION_PLUGIN} />,
};
export const VoiceOtherSessionDark = {
  tags: ['mockup'],
  render: () => <VoiceScenario sessionId="s-voice-other-dark" scheme="dark" plugin={VOICE_OTHER_SESSION_PLUGIN} />,
};
export const VoiceLiveConstrainedDark = {
  tags: ['mockup'],
  render: () => (
    <VoiceScenario
      sessionId="s-voice-constrained"
      scheme="dark"
      plugin={VOICE_ACTIVE_PLUGIN}
      width={390}
      height={640}
    />
  ),
};
export const VoiceLiveLargeTextLight = {
  tags: ['mockup'],
  render: () => (
    <VoiceScenario
      sessionId="s-voice-large-text"
      scheme="light"
      plugin={VOICE_ACTIVE_PLUGIN}
      width={360}
      height={780}
      fontScale={1.35}
    />
  ),
};

function VoiceActionsScrolledScenario({
  sessionId,
  scheme,
  width,
  height,
  fontScale = 1,
}: {
  sessionId: string;
  scheme: DesignScheme;
  width: number;
  height: number;
  fontScale?: number;
}) {
  resetWebPlugins();
  installWebPlugins([
    defineNativePlugin({
      id: 'story-voice-actions-scrolled',
      fills: [
        {
          slot: HOST_SLOTS.activity,
          id: 'voice-live-active-actions',
          component: () => <StoryVoiceCard mode="live-active" scheme={scheme} fontScale={fontScale} />,
        },
        {
          slot: HOST_SLOTS.activity,
          id: 'voice-other-session-actions',
          component: () => <StoryVoiceCard mode="other-session" scheme={scheme} fontScale={fontScale} />,
        },
      ],
    }),
  ]);
  sessionStoreFor(sessionId).setState((state) => ({
    ...state,
    statuses: {},
  }));
  const slotProps = nativeSlotProps(sessionId, {}, noop);
  return (
    <PhoneFrame scheme={scheme} width={width} height={height}>
      <ActivitySheet
        sessionId={sessionId}
        open
        onOpenChange={noop}
        slotProps={slotProps}
        scope="Scrolled to Voice actions (2/2)"
      />
    </PhoneFrame>
  );
}

export const VoiceLiveConstrainedActionsLight = {
  tags: ['mockup'],
  render: () => (
    <VoiceActionsScrolledScenario
      sessionId="s-voice-constrained-actions-light"
      scheme="light"
      width={390}
      height={640}
    />
  ),
};
export const VoiceLiveConstrainedActionsDark = {
  tags: ['mockup'],
  render: () => (
    <VoiceActionsScrolledScenario sessionId="s-voice-constrained-actions-dark" scheme="dark" width={390} height={640} />
  ),
};
export const VoiceLiveLargeTextActionsLight = {
  tags: ['mockup'],
  render: () => (
    <VoiceActionsScrolledScenario
      sessionId="s-voice-large-actions-light"
      scheme="light"
      width={360}
      height={780}
      fontScale={1.35}
    />
  ),
};
export const VoiceLiveLargeTextActionsDark = {
  tags: ['mockup'],
  render: () => (
    <VoiceActionsScrolledScenario
      sessionId="s-voice-large-actions-dark"
      scheme="dark"
      width={360}
      height={780}
      fontScale={1.35}
    />
  ),
};
