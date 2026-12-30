import type { ChipTone, NativeColorToken, StatusTone } from '@agimon-ai/po-theme';

/**
 * The token each tone vocabulary reads as natively, the same pairs the web
 * components name as classes. Components index the Unistyles theme with these,
 * so a tone and its colour are named once.
 */

/** The ink of a chip tone; neutral is quiet `dim`, every accent is itself. */
export const CHIP_INK: Readonly<Record<ChipTone, NativeColorToken>> = {
  neutral: 'dim',
  blue: 'blue',
  green: 'green',
  yellow: 'yellow',
  red: 'red',
  magenta: 'magenta',
  violet: 'violet',
  cyan: 'cyan',
  orange: 'orange',
  teal: 'teal',
};

/** The ink and tinted fill of a status pill. Running stays yellow, matching the web. */
export const STATUS_COLORS: Readonly<Record<StatusTone, { ink: NativeColorToken; fill: NativeColorToken }>> = {
  neutral: { ink: 'faint', fill: 'panel' },
  running: { ink: 'yellow', fill: 'tint-yellow' },
  ok: { ink: 'green', fill: 'tint-green' },
  error: { ink: 'red', fill: 'tint-red' },
  info: { ink: 'blue', fill: 'tint-blue' },
  accent: { ink: 'magenta', fill: 'tint-magenta' },
};
