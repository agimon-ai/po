import { PERSONA_PRESETS } from '../../../constants/personaPresets';

export type ProfilePersonality = (typeof PERSONA_PRESETS)[number]['id'];

export interface NewProfileDraft {
  alias: string;
  displayName: string;
  preset: ProfilePersonality;
}

export interface NewProfileFormProps {
  value: NewProfileDraft;
  pending?: boolean;
  error?: string;
  onChange: (value: NewProfileDraft) => void;
  onCancel: () => void;
  onCreate: () => void;
}

export const PROFILE_ALIAS_MAX = 40;
export const PROFILE_NAME_MAX = 80;
export const PROFILE_ALIAS_PATTERN = '[a-z0-9][a-z0-9\\-]{0,39}';
export const EMPTY_PROFILE_DRAFT: NewProfileDraft = { alias: '', displayName: '', preset: 'focused' };

export function canCreateProfile(value: NewProfileDraft): boolean {
  return (
    value.displayName.trim().length > 0 &&
    value.displayName.length <= PROFILE_NAME_MAX &&
    new RegExp(`^${PROFILE_ALIAS_PATTERN}$`, 'u').test(value.alias) &&
    PERSONA_PRESETS.some(({ id }) => id === value.preset)
  );
}
