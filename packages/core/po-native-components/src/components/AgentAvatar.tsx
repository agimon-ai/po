import { useT } from '@agimon-ai/po-core/native';
import type { DotTone } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SparklesIcon, UsersIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { Dot } from './Dot';

/** How an agent is doing, as the avatar's corner dot shows it. */
export type AgentState = 'running' | 'waiting' | 'done' | 'failed';

/** One letter for a first name, two for a hyphenated agent name (`po-developer` is PD). */
export function agentInitials(name: string): string {
  return name
    .split(/[-_.\s()[\]]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
}

// ponytail: mirrors po-web-components AgentAvatar's tint hash; keep the two in step so a seed reads the same tint.
const TINTS = ['green', 'teal', 'blue', 'cyan', 'yellow', 'violet'] as const;
export type Tint = (typeof TINTS)[number];

/** The tint an avatar seed always reads as, so surfaces outside React Native can paint the same face. */
export function tintFor(seed: string): Tint {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return TINTS[hash % TINTS.length] ?? 'green';
}

const RING = 2;

const STATE_DOT: Readonly<Record<AgentState, DotTone>> = {
  running: 'green',
  waiting: 'yellow',
  done: 'neutral',
  failed: 'red',
};

/** Point sides: `sm` 24, `md` 32, `lg` 40, `xl` 44, as in po-web-components. */
export type AgentAvatarSize = 'sm' | 'md' | 'lg' | 'xl';

const SIDE: Readonly<Record<AgentAvatarSize, number>> = { sm: 24, md: 32, lg: 40, xl: 44 };

/** Which assistant mark a face carries; a coordinator is an assistant that leads its workspace. */
export type AssistantKind = 'assistant' | 'coordinator';

/**
 * The corner badge that tells an assistant from a one-off session: sparkles for an assistant,
 * people for a coordinator. Decorative; the avatar's label names the role.
 */
export function AssistantMark({ kind, style }: { kind: AssistantKind; style?: object }) {
  const Icon = kind === 'coordinator' ? UsersIcon : SparklesIcon;
  return (
    <View testID={`assistant-mark-${kind}`} style={[styles.mark(kind), style]}>
      <Icon size={10} color="green" />
    </View>
  );
}

/**
 * An agent's face: its avatar image when provided and loaded, else its initials on a tint fixed by `seed`, with its
 * state as a corner dot. An `assistant` or `coordinator` reads as a jade squircle with an AssistantMark; a `dormant`
 * one shows a hollow yellow dot in place of its state.
 */
export function AgentAvatar({
  name,
  seed = name,
  image,
  state,
  size = 'md',
  assistant = false,
  coordinator = false,
  dormant = false,
}: {
  name: string;
  seed?: string;
  image?: string;
  state?: AgentState;
  size?: AgentAvatarSize;
  /** A persistent assistant rather than a one-off session. */
  assistant?: boolean;
  /** The workspace's coordinator assistant; implies `assistant`. */
  coordinator?: boolean;
  /** Asleep between wake periods. */
  dormant?: boolean;
}) {
  const t = useT();
  const [failedImage, setFailedImage] = useState<string | undefined>(undefined);
  const showImage = Boolean(image && failedImage !== image);
  const kind: AssistantKind | undefined = coordinator ? 'coordinator' : assistant ? 'assistant' : undefined;
  const who =
    kind === 'coordinator'
      ? t('nativeComponents.agentAvatar.coordinatorLabel', '{name}, coordinator assistant', { name })
      : kind === 'assistant'
        ? t('nativeComponents.agentAvatar.assistantLabel', '{name}, assistant', { name })
        : name;
  const shownState = dormant ? t('nativeComponents.agentAvatar.dormant', 'dormant') : state;
  const side = SIDE[size];
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={shownState ? `${who}, ${shownState}` : who}
      testID="agent-avatar"
      style={styles.frame}
    >
      <View style={kind ? styles.squircle(kind, side) : styles.face(tintFor(seed), side)}>
        {showImage ? (
          <Image
            accessibilityIgnoresInvertColors
            source={{ uri: image }}
            style={styles.image}
            onError={() => setFailedImage(image)}
          />
        ) : (
          <Text style={kind ? styles.assistantInitials : styles.initials}>{agentInitials(name)}</Text>
        )}
      </View>
      {kind ? <AssistantMark kind={kind} style={styles.markCorner} /> : null}
      {dormant ? (
        <View testID="agent-avatar-dormant" style={styles.dormant} />
      ) : state ? (
        <Dot tone={STATE_DOT[state]} size="md" pulse={state === 'running'} style={styles.dot} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { flexShrink: 0 },
  // `size-6` and `size-8`.
  face: (tint: Tint, side: number) => ({
    width: side,
    height: side,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.borderRadius.full,
    overflow: 'hidden',
    backgroundColor: theme.colors[`tint-${tint}`],
  }),
  // `rounded-lg` at 24-32, `rounded-xl` (no native step, so lg plus two xs) at 40-44, with a jade tint and ring.
  squircle: (kind: AssistantKind, side: number) => ({
    width: side,
    height: side,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: side >= 40 ? theme.borderRadius.lg + 2 * theme.borderRadius.xs : theme.borderRadius.lg,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: kind === 'coordinator' ? theme.colors.selected : theme.colors['edge-green'],
    backgroundColor: theme.colors['tint-green'],
  }),
  assistantInitials: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.green,
  },
  // `size-3.5 rounded-full bg-po-panel ring-1`.
  mark: (kind: AssistantKind) => ({
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: kind === 'coordinator' ? theme.colors.selected : theme.colors['edge-green'],
    backgroundColor: theme.colors.panel,
  }),
  markCorner: { position: 'absolute', top: -4, right: -4 },
  // `size-2 rounded-full bg-po-panel ring-2 ring-po-yellow`: hollow, so it reads as asleep rather than a state.
  dormant: {
    position: 'absolute',
    right: -2 - RING,
    bottom: -2 - RING,
    width: theme.spacing(2) + 2 * RING,
    height: theme.spacing(2) + 2 * RING,
    borderRadius: theme.borderRadius.full,
    borderWidth: RING,
    borderColor: theme.colors.yellow,
    backgroundColor: theme.colors.panel,
  },
  image: {
    width: '100%',
    height: '100%',
  },
  initials: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  // `-right-0.5 -bottom-0.5 ring-2 ring-po-panel`: a ring sits outside the dot, a border inside, so the box grows by it.
  dot: {
    position: 'absolute',
    right: -2 - RING,
    bottom: -2 - RING,
    width: theme.spacing(2) + 2 * RING,
    height: theme.spacing(2) + 2 * RING,
    borderWidth: RING,
    borderColor: theme.colors.panel,
  },
}));
