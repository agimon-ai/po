import { ImpactFeedbackStyle, impactAsync, selectionAsync } from 'expo-haptics';
import { Platform } from 'react-native';

/*
 * The whole haptics policy. A light impact confirms a press that commits
 * something (primary, danger and success buttons); a selection tick marks a
 * choice among options (tabs, segmented controls, menu items). Nothing else
 * buzzes: calm by default.
 */

/**
 * Haptics are a courtesy. A device without a haptic engine, or with haptics
 * turned off, rejects the call, and the press it accompanies must still go
 * through, so a rejection resolves to "no buzz" and nothing more.
 */
function courtesy(feedback: () => Promise<void>): void {
  if (Platform.OS === 'web') return;
  feedback().catch(() => undefined);
}

/** A light impact for a committing press. */
export function impactLight(): void {
  courtesy(() => impactAsync(ImpactFeedbackStyle.Light));
}

/** A selection tick for choosing one option among several. */
export function selectionTick(): void {
  courtesy(() => selectionAsync());
}
