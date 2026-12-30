import { HStack, VStack, Text, Image, Circle, Spacer } from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  background,
  clipShape,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  padding,
  resizable,
} from '@expo/ui/swift-ui/modifiers';
import { createLiveActivity, type LiveActivityEnvironment } from 'expo-widgets';

import type { SessionActivityProps } from './lifecycle';

export const sessionActivity = createLiveActivity(
  'SessionActivity',
  (props: SessionActivityProps, environment: LiveActivityEnvironment) => {
    'widget';
    const theme = props.themes[environment.colorScheme];
    // The Dynamic Island is always black, whatever the system appearance.
    const island = props.themes.dark;
    const unit = props.spacing;
    const status = environment.isStale && props.status !== 'finished' ? 'stale' : props.status;
    const ink = (t: typeof theme) =>
      status === 'working' ? t.green : status === 'question' || status === 'approval' ? t.magenta : t.dim;
    const face = (small: boolean, t: typeof theme) =>
      props.avatar ? (
        <Image
          uiImage={props.avatar}
          modifiers={[
            resizable(),
            frame({ width: unit * (small ? 6 : 8), height: unit * (small ? 6 : 8) }),
            clipShape('circle'),
          ]}
        />
      ) : (
        <Text
          modifiers={[
            font({ textStyle: 'caption' }),
            foregroundStyle(t.hi),
            frame({ width: unit * (small ? 6 : 8), height: unit * (small ? 6 : 8) }),
            background(t.tint),
            clipShape('circle'),
          ]}
        >
          {props.initials}
        </Text>
      );
    const dot = (t: typeof theme) => (
      <Circle modifiers={[frame({ width: unit * 2, height: unit * 2 }), foregroundStyle(ink(t))]} />
    );
    const stateLine = (t: typeof theme) => (
      <HStack spacing={unit * 2}>
        {dot(t)}
        <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(t.dim)]}>{props.labels[status]}</Text>
      </HStack>
    );
    const name = (t: typeof theme) => (
      <Text
        modifiers={[
          // System font: the widget extension does not bundle the app's fonts, and a missing custom family drops the weight.
          font({ weight: 'semibold', textStyle: 'footnote' }),
          foregroundStyle(t.hi),
          lineLimit(1),
        ]}
      >
        {props.name}
      </Text>
    );
    return {
      banner: (
        <HStack spacing={unit * 3} modifiers={[padding({ all: unit * 3 }), background(theme.panel)]}>
          {face(false, theme)}
          <VStack alignment="leading" spacing={unit}>
            {name(theme)}
            {stateLine(theme)}
          </VStack>
          <Spacer />
        </HStack>
      ),
      minimal: face(true, island),
      compactLeading: face(true, island),
      // Labels like "Question waiting" do not fit beside the camera; the dot carries the state, VoiceOver the words.
      compactTrailing: <HStack modifiers={[accessibilityLabel(props.labels[status])]}>{dot(island)}</HStack>,
      expandedLeading: face(false, island),
      expandedCenter: (
        <VStack alignment="leading" spacing={unit} modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}>
          {name(island)}
          {stateLine(island)}
        </VStack>
      ),
      expandedTrailing:
        props.approvalCount > 0 ? (
          <Text
            modifiers={[
              font({ textStyle: 'caption' }),
              foregroundStyle(island.dim),
              accessibilityLabel(props.approvalLabel),
            ]}
          >
            {props.approvalCount}
          </Text>
        ) : null,
    };
  },
);
