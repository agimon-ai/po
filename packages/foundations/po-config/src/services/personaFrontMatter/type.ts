import type { PersonaVoiceOverride } from '../../types/profiles';

/**
 * The identity fields a person may change in a persona's `profile.md`.
 *
 * Absent leaves a field as it is and `null` removes it. `role` and `icon` are deliberately not editable:
 * `role` decides whether a coordinator profile may be rewritten, and the icon is a separate file.
 */
export interface PersonaIdentityEdit {
  readonly name?: string | null;
  /** The whole voice override: fields left out of it are removed. An empty override removes the voice. */
  readonly voice?: PersonaVoiceOverride | null;
}
