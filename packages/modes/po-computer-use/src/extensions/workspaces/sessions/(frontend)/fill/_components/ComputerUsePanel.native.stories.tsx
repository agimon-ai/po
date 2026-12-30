import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { ComputerUseSessionView } from '../../../../../../types/computerUseApi';
import type {} from '../../../../../../types/unistyles.native';
import { computerUse } from '../../_lib/computerUseStore.native';
import { ComputerUsePanel, ComputerUseView } from './ComputerUsePanel.native';
import { LiveDesktopTarget } from './LiveDesktopTarget.native';

type Phase = ComputerUseSessionView['phase'];

const TARGET = { applicationName: 'Reports', windowTitle: 'Reports: Acme' };
const RECORDING = {
  artifactId: 'rec-41c9',
  status: 'ready' as const,
  actionCount: 6,
  completedAt: '2024-05-14T14:32:10.000Z',
};

function Target({
  initial = 'inactive',
  error,
  fixture,
}: {
  initial?: Phase;
  error?: string;
  fixture?: Partial<ComputerUseSessionView>;
}) {
  const [phase, setPhase] = useState(initial);
  return (
    <ComputerUseView
      state={{
        sessionId: 'native-target',
        revision: 1,
        wake: 1,
        phase,
        ...(phase === 'awaiting_confirmation' || phase === 'activating'
          ? { target: TARGET, durationMs: 900_000 }
          : phase === 'active' || phase === 'stopping'
            ? { target: TARGET, durationMs: 300_000 }
            : {}),
        ...fixture,
      }}
      error={error}
      onCancel={() => setPhase('inactive')}
      onStop={() => setPhase('stopping')}
    />
  );
}

function Preview({ scheme = 'dark', children }: { scheme?: 'light' | 'dark'; children?: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.page}>
        <Text style={styles.title}>Computer use</Text>
        {children ?? (
          <>
            <View style={styles.card}>
              <Target initial="awaiting_confirmation" />
            </View>
            <View style={styles.card}>
              <Target initial="active" />
            </View>
            <View style={styles.card}>
              <Target initial="failed" error="The activation request was declined." />
            </View>
            <View style={styles.card}>
              <Target initial="stopping" />
            </View>
          </>
        )}
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/ComputerUse/ComputerUsePanel',
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Preview /> };
export const Light = { render: () => <Preview scheme="light" /> };
export const Dark = { render: () => <Preview scheme="dark" /> };

/** Runs the production container against a deterministic channel, never a live Mac. */
function ActivationFixture() {
  const sessionId = 'native-computer-use-flow';
  useEffect(() => {
    computerUse.reset();
    computerUse.update(sessionId, () => ({
      state: {
        sessionId,
        revision: 1,
        wake: 1,
        phase: 'awaiting_confirmation',
      },
      targets: [],
    }));
    return () => computerUse.reset();
  }, []);
  const changePhase = useCallback((phase: Phase) => {
    computerUse.update(sessionId, (current) => ({
      ...current,
      state: {
        ...current.state,
        revision: current.state.revision + 1,
        phase,
        ...(phase === 'active'
          ? {
              target: { scope: 'desktop' },
              durationMs: 300_000,
            }
          : {}),
      },
    }));
  }, []);
  const sendFrame = useCallback<WebPluginSlotProps['sendSessionFrame']>(
    (_id, frame) => {
      const action = (frame.payload as { action?: string })?.action;
      if (action === 'stop') changePhase('inactive');
    },
    [changePhase],
  );
  return (
    <View style={styles.page}>
      <View style={styles.card}>
        <ComputerUsePanel {...slotPropsFixture({ sessionId }).props} sendSessionFrame={sendFrame} />
      </View>
      <Button variant="outline" onPress={() => changePhase('active')}>
        Fixture: control starts
      </Button>
    </View>
  );
}

export const ActivationFlow = {
  render: () => (
    <PoNativeProvider>
      <ActivationFixture />
    </PoNativeProvider>
  ),
};
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  page: {
    flexGrow: 1,
    minHeight: 852,
    width: '100%',
    padding: theme.spacing(4),
    gap: theme.spacing(4),
    backgroundColor: theme.colors.rail,
  },
  card: {
    padding: theme.spacing(4),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.lg,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
}));

export const TargetsLight = {
  name: 'Idle Light',
  render: () => (
    <Preview scheme="light">
      <Target />
    </Preview>
  ),
};
export const TargetsDark = {
  name: 'Idle Dark',
  render: () => (
    <Preview>
      <Target />
    </Preview>
  ),
};
export const ActiveDesktopLight = {
  render: () => (
    <Preview scheme="light">
      <Target initial="active" fixture={{ target: { scope: 'desktop' } }} />
    </Preview>
  ),
};
export const ActiveDesktopDark = {
  render: () => (
    <Preview>
      <Target initial="active" fixture={{ target: { scope: 'desktop' } }} />
    </Preview>
  ),
};
export const RecordingSavedLight = {
  name: 'Recording Finished Light',
  render: () => (
    <Preview scheme="light">
      <Target fixture={{ artifact: RECORDING }} />
    </Preview>
  ),
};
export const RecordingSavedDark = {
  name: 'Recording Finished Dark',
  render: () => (
    <Preview>
      <Target fixture={{ artifact: RECORDING }} />
    </Preview>
  ),
};
export const FailedWithRecordingLight = {
  render: () => (
    <Preview scheme="light">
      <Target
        initial="failed"
        fixture={{
          failure: {
            code: 'grant_expired',
            message: 'The activation grant expired before the action ran.',
          },
          artifact: RECORDING,
        }}
      />
    </Preview>
  ),
};
export const FailedWithRecordingDark = {
  render: () => (
    <Preview>
      <Target
        initial="failed"
        fixture={{
          failure: {
            code: 'grant_expired',
            message: 'The activation grant expired before the action ran.',
          },
          artifact: RECORDING,
        }}
      />
    </Preview>
  ),
};
export const NoSessionLight = {
  render: () => (
    <Preview scheme="light">
      <ComputerUsePanel {...slotPropsFixture({ sessionId: null }).props} />
    </Preview>
  ),
};
export const NoSessionDark = {
  render: () => (
    <Preview>
      <ComputerUsePanel {...slotPropsFixture({ sessionId: null }).props} />
    </Preview>
  ),
};
export const TakeoverLight = {
  render: () => (
    <Preview scheme="light">
      <LiveDesktopTarget panel recording initial="takeover" />
    </Preview>
  ),
};
export const TakeoverDark = {
  render: () => (
    <Preview>
      <LiveDesktopTarget panel recording initial="takeover" />
    </Preview>
  ),
};
export const LiveNonOwner = {
  render: () => (
    <Preview>
      <LiveDesktopTarget panel owner={false} initial="takeover" />
    </Preview>
  ),
};
export const RecordingFailed = {
  render: () => (
    <Preview>
      <Target fixture={{ artifact: { ...RECORDING, status: 'failed' } }} />
    </Preview>
  ),
};
