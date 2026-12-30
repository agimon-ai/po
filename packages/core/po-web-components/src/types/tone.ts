/**
 * The tone vocabularies every surface shares.
 *
 * Three of them exist because they answer different questions. A chromatic
 * tone names a colour ("this chip is violet"), a status tone names an outcome
 * ("this run failed"), and a line tone names a role inside a body of text.
 * They live here, not beside the components that draw them, so a consumer can
 * translate between them without importing a component, and so adding a tone
 * to one table without the others fails to compile.
 */

export {
  ACCENT_TONES,
  type AccentTone,
  CHIP_TONES,
  type ChipTone,
  DOT_TONES,
  type DotTone,
  MESSAGE_LINE_TONES,
  type MessageLineTone,
  STATUS_TONES,
  type StatusTone,
} from '@agimon-ai/po-theme';
