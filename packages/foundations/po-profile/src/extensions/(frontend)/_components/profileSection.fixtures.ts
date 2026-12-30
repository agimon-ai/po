import { defaultSection, type SectionFixedRow, type SectionValues } from './profileSectionTypes';

export const rheaIdentity: SectionValues = { displayName: 'Rhea', voice: 'Karen', voiceRate: '175' };
export const rheaPersona: SectionValues = {
  persona: 'Keep the work small and verified. Explain the trade-offs before changing direction.',
};
export const rheaSettings: SectionValues = {
  preset: 'copilot',
  domains: 'development',
  wakePeriod: '6h',
  wakePrompt: 'Check in on open work',
  timezone: 'Australia/Sydney',
};
export const rheaDefault: SectionValues = { defaultProfile: 'rhea' };

export const defaultChoices = [
  { value: 'rhea', label: 'Rhea', detail: 'Personal' },
  { value: 'ponytail', label: 'Ponytail', detail: 'Personal' },
];
export const rheaDefaultSection = defaultSection(defaultChoices);

/** Role is shown, never edited: the coordinator flow depends on it. */
export const rheaFixedRows: readonly SectionFixedRow[] = [{ label: 'Role', value: 'Systems architect' }];

export const identityDraft: SectionValues = { ...rheaIdentity, displayName: 'Rhea Quinn', voiceRate: '180' };
export const identityInvalid: SectionValues = { displayName: '', voice: 'Karen', voiceRate: 'fast' };
export const settingsDraft: SectionValues = { ...rheaSettings, domains: 'development, design', wakePeriod: '4h' };
export const settingsInvalid: SectionValues = {
  preset: 'co pilot',
  domains: 'development, ',
  wakePeriod: '5m',
  wakePrompt: 'Check in on open work',
  timezone: 'Sydney',
};
export const settingsPromptOnly: SectionValues = { ...rheaSettings, wakePeriod: '' };

export const longPersona: SectionValues = {
  persona: Array.from(
    { length: 6 },
    (_, index) =>
      `Rule ${index + 1}. Keep the work small and verified, and say what changed and why before moving on to the next step, even when the change looks obvious.`,
  ).join('\n\n'),
};
export const longDisplayName: SectionValues = {
  ...rheaIdentity,
  displayName: 'Rhea Quinn, principal systems architect for the Agiflow platform team',
};

export const conflictMessage = 'Your changes are kept here. Reload to see the latest version before saving.';
export const failureMessage = 'Po could not save this section. Your changes are still here. Try again.';
