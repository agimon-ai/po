/** Native-backed components and state that must retain the shell's singleton identity. */
export {
  ATTACHMENT_STACK_ACTIVE_OFFSET_X,
  ATTACHMENT_STACK_FAIL_OFFSET_Y,
  ATTACHMENT_STACK_COMPACT_HEIGHT,
  ATTACHMENT_STACK_HEIGHT,
  type AttachmentCard,
  type AttachmentCardKind,
  AttachmentCardStack,
  type AttachmentCardStackProps,
  type AttachmentCardStatus,
  settleIndex as attachmentStackSettleIndex,
} from '../components/AttachmentCardStack';
export { LiveDuration, type LiveDurationProps, type LiveDurationReading } from '../components/LiveDuration';
export {
  dismissSheet,
  hasPresentedSheets,
  MessageItemContext,
  MessageItemGroupContext,
  type MessageItemState,
  type OpenSheet,
  registerSheet,
  sheetsYielded,
  subscribePresentedSheets,
  unregisterSheet,
  yieldSheets,
} from '../components/NativeShellState';
export { PoNativeProvider, type PoNativeProviderProps } from '../components/PoNativeProvider';
export { SWIPE_REPLY_DISTANCE, SwipeReply, type SwipeReplyProps, swipeReplies } from '../components/SwipeReply';
export { IconColorContext } from '../icons/IconColorContext';
export { InsideSheetContext, useInsideSheet } from '../lib/insideSheet';
