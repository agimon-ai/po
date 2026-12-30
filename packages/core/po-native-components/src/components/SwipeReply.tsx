import type { ReactNode } from 'react';
import { View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

import { impactLight } from '../lib/haptics';
import {
  ATTACHMENT_STACK_ACTIVE_OFFSET_X,
  ATTACHMENT_STACK_FAIL_OFFSET_Y,
  type AttachmentCardStackProps,
  useReducedMotion,
} from './AttachmentCardStack';

/*
 * A row that replies when swiped sideways, such as a message's swipe-to-quote.
 * It uses the attachment stack's own offsets, and hands its gesture to the
 * children so a nested AttachmentCardStack can block it: inside the stack the
 * stack's Pan wins, so a swipe there changes cards and never quotes.
 */

/** Travel past which a released swipe replies. */
export const SWIPE_REPLY_DISTANCE = 56;
const MAX_TRAVEL = 72;
const SPRING = { damping: 20, stiffness: 220, mass: 0.6 } as const;

/** True when a released swipe travelled far enough, in either direction, to reply. */
export function swipeReplies(translationX: number): boolean {
  return Math.abs(translationX) >= SWIPE_REPLY_DISTANCE;
}

export interface SwipeReplyProps {
  /** Called once when a swipe is released past the reply distance. */
  onReply: () => void;
  /** False leaves the row still and the gesture off. */
  enabled?: boolean;
  /** Receives this row's gesture, for an AttachmentCardStack's `block`. */
  children: (block: AttachmentCardStackProps['block']) => ReactNode;
}

/** Swipe sideways to reply. Long press and accessibility actions stay the way to reach the same action. */
export function SwipeReply({ onReply, enabled = true, children }: SwipeReplyProps) {
  const reduced = useReducedMotion();
  const offset = useSharedValue(0);
  const pan = usePanGesture({
    runOnJS: true,
    enabled,
    activeOffsetX: ATTACHMENT_STACK_ACTIVE_OFFSET_X,
    failOffsetY: ATTACHMENT_STACK_FAIL_OFFSET_Y,
    onUpdate: (event) => {
      // Under Reduce Motion the row does not slide; the reply still fires on release.
      if (!reduced) offset.value = Math.max(-MAX_TRAVEL, Math.min(MAX_TRAVEL, event.translationX));
    },
    onDeactivate: (event) => {
      if (swipeReplies(event.translationX)) {
        impactLight();
        onReply();
      }
      offset.value = reduced ? 0 : withSpring(0, SPRING);
    },
  });
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  if (!enabled) return <View>{children(undefined)}</View>;
  return (
    <GestureDetector gesture={pan}>
      <Animated.View style={style}>{children(pan)}</Animated.View>
    </GestureDetector>
  );
}
