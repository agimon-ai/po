import { useT } from '@agimon-ai/po-core/native';
import { CheckIcon, fontOf, Spinner } from '@agimon-ai/po-native-components';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import { sessionStoreFor } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface ActivityPanelProps {
  /** What Po is doing now; undefined when idle. */
  status?: string;
  error?: string;
}

/** The working line above the composer: a quiet spinner and the words. Package groups live in the Activity sheet. */
export function ActivityPanel({ status, error }: ActivityPanelProps) {
  if (!status && !error) return null;
  return (
    <View style={styles.panel} accessibilityLiveRegion="polite" accessibilityRole={error ? 'alert' : 'text'}>
      {error ? (
        <Text style={[styles.text, styles.error]}>{error}</Text>
      ) : (
        <>
          {/* The text below is what a screen reader reads, so the spinner stays decorative. */}
          <Spinner color="green" />
          <Text style={styles.text} numberOfLines={1}>
            {status}
          </Text>
        </>
      )}
    </View>
  );
}

/** Only a currently open run may animate. A stopped or failed run is never a success. */
export function CrewActivity({
  sessionId,
  crew,
  composerCue,
}: {
  sessionId: string;
  composerCue?: boolean;
  crew: { name: string; icon?: string };
}) {
  const surfaceActive = useSurfaceActivity();
  const t = useT();
  const store = sessionStoreFor(sessionId);
  const operation = useStore(store, (state) => state.lifecycle?.operation);
  const active = useStore(store, (state) =>
    state.lifecycle ? state.lifecycle.operation?.kind === 'run' : state.streaming,
  );
  const tool = useStore(store, (state) => state.activeTools.findLast((item) => item.running)?.name);
  const replying = useStore(store, (state) => {
    const last = state.entries.at(-1);
    return last?.kind === 'assistant' && last.streaming && Boolean(last.text);
  });
  const outcome = useStore(store, (state) => {
    if (active || state.hasNewerHistory) return undefined;
    const last = state.entries.at(-1);
    if (last?.kind === 'notice' && last.tone === 'error') return 'failed';
    if (last?.kind === 'assistant' && last.authExpired) return 'failed';
    if (last?.kind === 'assistant' && last.text && !last.streaming) return last.id;
    return undefined;
  });
  const stopping = operation?.status === 'aborting';
  const run = active && !stopping ? (operation?.id ?? 'streaming') : undefined;
  const [shown, setShown] = useState<string>();
  const [ready, setReady] = useState<string>();
  const previous = useRef(false);
  useEffect(() => {
    if (!surfaceActive) {
      previous.current = false;
      setShown(undefined);
      setReady(undefined);
      return;
    }
    const completed = previous.current && !active && !stopping;
    previous.current = Boolean(run);
    setShown(undefined);
    setReady(undefined);
    if (run) {
      const timer = setTimeout(() => setShown(run), 400);
      return () => clearTimeout(timer);
    }
    if (completed && outcome && outcome !== 'failed') {
      setReady(outcome);
      const timer = setTimeout(() => setReady(undefined), 2000);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [surfaceActive, run, active, stopping, outcome]);
  const working = run && run === shown;
  const done = !active && ready && ready === outcome;
  const failure = !active && outcome === 'failed';
  if ((!working || composerCue) && !done && !stopping && !failure) return null;
  return (
    <View style={styles.panel} accessibilityLiveRegion="polite">
      {done ? (
        <CrewMotion>
          <CheckIcon color="green" size={16} />
        </CrewMotion>
      ) : working && crew.icon && !replying ? (
        <CrewMotion pulse>
          <Image accessible={false} source={{ uri: crew.icon }} resizeMode="contain" style={styles.face} />
        </CrewMotion>
      ) : null}
      <Text style={styles.text}>
        {stopping
          ? t('nativeDashboard.session.stopping', 'Stopping…')
          : failure
            ? t('nativeDashboard.session.blocked', 'Review the error above and try again.')
            : done
              ? t('nativeDashboard.session.ready', 'Ready')
              : tool
                ? t('nativeDashboard.session.tool', 'Running {name}', { name: tool })
                : t('nativeDashboard.session.crewWorking', '{name} is working', { name: crew.name })}
      </Text>
    </View>
  );
}

/** Row recycling must not replay a question's entrance. */
export function CrewMotion({
  children,
  pulse = false,
  seen,
  id,
}: {
  children: ReactNode;
  pulse?: boolean;
  seen?: Set<string>;
  id?: string;
}) {
  const surfaceActive = useSurfaceActivity();
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (!surfaceActive) {
      opacity.setValue(1);
      return;
    }
    if (seen && id) {
      if (seen.has(id)) return undefined;
      seen.add(id);
    }
    let live = true;
    let animation: Animated.CompositeAnimation | undefined;
    function update(reduce: boolean) {
      animation?.stop();
      opacity.setValue(1);
      if (reduce) return;
      if (!pulse) opacity.setValue(0.8);
      animation = !pulse
        ? Animated.timing(opacity, { toValue: 1, duration: 160, useNativeDriver: true })
        : Animated.loop(
            Animated.sequence(
              [0.72, 1].map((toValue) => Animated.timing(opacity, { toValue, duration: 800, useNativeDriver: true })),
            ),
          );
      animation.start();
    }
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', (reduce) => {
      live = false;
      update(reduce || !pulse);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (reduce) => {
        if (live) update(reduce);
      },
      () => {
        // Keep the panel still if the device cannot report its motion preference.
        if (live) update(true);
      },
    );
    return () => {
      live = false;
      subscription.remove();
      animation?.stop();
    };
  }, [surfaceActive, opacity, pulse, seen, id]);
  return <Animated.View style={{ opacity }}>{children}</Animated.View>;
}

const styles = StyleSheet.create((theme) => ({
  face: { width: 40, height: 40 },
  panel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(1.5),
  },
  text: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  error: {
    color: theme.colors.red,
  },
}));
