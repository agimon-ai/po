import type { t as Translate } from '@agimon-ai/po-core/web';

import { PERSONA_TEXT_MAX_CHARS } from '../../../constants/profileManagement';

/**
 * The DOM-free contract the web and native section editors share. The editors only draw fields and report
 * intent. The server stays the authority: these checks mirror its rules so a mistake shows before a save,
 * and a request that passes here can still be refused.
 */
export type ProfileSectionId = 'identity' | 'persona' | 'playbook' | 'settings' | 'default';
export type SectionValues = Readonly<Record<string, string>>;
export type SectionErrors = Readonly<Record<string, string>>;
/** `saved` and `conflict` are only ever set by the caller, after the server answered. */
export type SectionStatus = 'idle' | 'saving' | 'saved' | 'conflict' | 'failed';
export type SectionRule = 'number' | 'name' | 'domains' | 'wakePeriod' | 'timezone';

export interface SectionOption {
  value: string;
  label: string;
  detail?: string;
}

export interface SectionField {
  key: string;
  label: string;
  kind: 'text' | 'textarea' | 'select';
  help?: string;
  placeholder?: string;
  mono?: boolean;
  rows?: number;
  required?: boolean;
  maxLength?: number;
  rule?: SectionRule;
  /** Another field that must be filled first, such as a check-in prompt that needs a period. */
  requires?: string;
  options?: readonly SectionOption[];
  /** The select's way back to no value. */
  clearLabel?: string;
}

export interface ProfileSectionDefinition {
  id: ProfileSectionId;
  title: string;
  description: string;
  fields: readonly SectionField[];
}

/** A value the person can see but not change here, such as a role the coordinator flow depends on. */
export interface SectionFixedRow {
  label: string;
  value: string;
}

export interface ProfileSectionEditorProps {
  section: ProfileSectionDefinition;
  /** The draft. It survives a failed or conflicting save. */
  values: SectionValues;
  /** What the file held when the draft started: the dirty check compares against it. */
  baseline: SectionValues;
  errors?: SectionErrors;
  status: SectionStatus;
  /** Plain words for a conflict or failure. Never a raw server error. */
  message?: string;
  fixedRows?: readonly SectionFixedRow[];
  onChange: (key: string, value: string) => void;
  /** Called only for a draft that changed and passed the checks. */
  onSave: () => void;
  /** Called with what failed so the caller can keep it in `errors`. */
  onInvalid: (errors: SectionErrors) => void;
  onCancel: () => void;
  onReload?: () => void;
}

/** Mirrors po-config: a preset or domain name. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const WAKE_PERIOD_PATTERN = /^([1-9][0-9]{0,4})([mhd])$/u;
const WAKE_UNIT_MINUTES = { m: 1, h: 60, d: 1440 } as const;
export const WAKE_MIN_MINUTES = 15;
export const WAKE_MAX_MINUTES = 7 * 1440;
export const MAX_DOMAINS = 32;
export const WAKE_PROMPT_MAX_LENGTH = 4000;
export const DISPLAY_NAME_MAX_LENGTH = 80;
/** Share the persona cap with the API. */
export const PERSONA_MAX_LENGTH = PERSONA_TEXT_MAX_CHARS;

export function splitDomains(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function ruleError(field: SectionField, value: string, t: typeof Translate): string | undefined {
  switch (field.rule) {
    case 'number':
      return /^\d+$/u.test(value) && Number(value) >= 80 && Number(value) <= 500
        ? undefined
        : t('profile.validation.voiceRate', '{label} must be a whole number from 80 to 500.', { label: field.label });
    case 'name':
      return NAME_PATTERN.test(value)
        ? undefined
        : t('profile.validation.name', '{label} can use letters, numbers, dots, dashes and underscores.', {
            label: field.label,
          });
    case 'domains': {
      const domains = splitDomains(value);
      if (domains.length > MAX_DOMAINS)
        return t('profile.validation.domainsMax', 'Use up to {limit} domains.', { limit: MAX_DOMAINS });
      return domains.every((domain) => NAME_PATTERN.test(domain))
        ? undefined
        : t(
            'profile.validation.domains',
            'Separate domains with commas. Each can use letters, numbers, dots, dashes and underscores.',
          );
    }
    case 'wakePeriod': {
      const match = WAKE_PERIOD_PATTERN.exec(value);
      const minutes = match
        ? Number(match[1]) * WAKE_UNIT_MINUTES[match[2] as keyof typeof WAKE_UNIT_MINUTES]
        : Number.NaN;
      return minutes >= WAKE_MIN_MINUTES && minutes <= WAKE_MAX_MINUTES
        ? undefined
        : t('profile.validation.period', 'Use 15m to 7d, such as 30m, 6h or 1d.');
    }
    case 'timezone':
      return validTimeZone(value)
        ? undefined
        : t('profile.validation.timezone', 'Use a time zone name such as Australia/Sydney.');
    default:
      return undefined;
  }
}

/** The first problem per field. An empty optional field is fine. */
export function validateSection(
  section: ProfileSectionDefinition,
  values: SectionValues,
  t: typeof Translate,
): SectionErrors {
  const errors: Record<string, string> = {};
  for (const field of section.fields) {
    const value = (values[field.key] ?? '').trim();
    if (value === '') {
      if (field.required)
        errors[field.key] = t('profile.validation.required', '{label} is required.', { label: field.label });
      continue;
    }
    if (field.maxLength !== undefined && value.length > field.maxLength) {
      errors[field.key] = t('profile.validation.maxLength', '{label} can be up to {limit} characters.', {
        label: field.label,
        limit: field.maxLength,
      });
      continue;
    }
    const problem = ruleError(field, value, t);
    if (problem) errors[field.key] = problem;
  }
  for (const field of section.fields) {
    if (!field.requires || errors[field.key] || (values[field.key] ?? '').trim() === '') continue;
    if ((values[field.requires] ?? '').trim() !== '') continue;
    const other = section.fields.find((candidate) => candidate.key === field.requires);
    errors[field.requires] = t('profile.validation.requires', '{other} is needed before {label}.', {
      other: other?.label ?? t('profile.validation.field', 'This field'),
      label: field.label.toLowerCase(),
    });
  }
  return errors;
}

export function sectionIsDirty(
  section: ProfileSectionDefinition,
  values: SectionValues,
  baseline: SectionValues,
): boolean {
  return section.fields.some((field) => (values[field.key] ?? '').trim() !== (baseline[field.key] ?? '').trim());
}

export type SectionSubmit = { ok: true } | { ok: false; errors: SectionErrors };

/** Whether a Save press may reach the caller. Success is never decided here: only the server can say it. */
export function prepareSectionSave(
  section: ProfileSectionDefinition,
  values: SectionValues,
  baseline: SectionValues,
  t: typeof Translate,
): SectionSubmit {
  const errors = validateSection(section, values, t);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return sectionIsDirty(section, values, baseline) ? { ok: true } : { ok: false, errors: {} };
}

export const identitySection: ProfileSectionDefinition = {
  id: 'identity',
  title: 'Identity',
  description: 'How this profile is named and sounds. Role, contact and avatar stay as they are.',
  fields: [
    { key: 'displayName', label: 'Display name', kind: 'text', required: true, maxLength: DISPLAY_NAME_MAX_LENGTH },
    { key: 'voice', label: 'Voice', kind: 'text', maxLength: 64, help: 'The voice name your device speaks with.' },
    {
      key: 'voiceRate',
      label: 'Voice rate',
      kind: 'text',
      rule: 'number',
      help: 'Words per minute. Leave empty to use your usual voice settings.',
    },
  ],
};

export const personaSection: ProfileSectionDefinition = {
  id: 'persona',
  title: 'Persona',
  description: 'The instructions this profile starts every session with. Saved to SOUL.md.',
  fields: [
    { key: 'persona', label: 'Persona', kind: 'textarea', required: true, maxLength: PERSONA_MAX_LENGTH, rows: 8 },
  ],
};

export const playbookSection: ProfileSectionDefinition = {
  id: 'playbook',
  title: 'Playbook',
  description: 'How this profile works. Saved as plain text to AGENTS.md.',
  fields: [{ key: 'playbook', label: 'Playbook', kind: 'textarea', maxLength: PERSONA_MAX_LENGTH, rows: 8 }],
};

export const settingsSection: ProfileSectionDefinition = {
  id: 'settings',
  title: 'Starts with',
  description: 'What a new session using this profile begins with.',
  fields: [
    { key: 'preset', label: 'Preset', kind: 'text', rule: 'name', mono: true, placeholder: 'copilot' },
    {
      key: 'domains',
      label: 'Domains',
      kind: 'text',
      rule: 'domains',
      mono: true,
      placeholder: 'development, design',
      help: 'Separate with commas.',
    },
    {
      key: 'wakePeriod',
      label: 'Check in every',
      kind: 'text',
      rule: 'wakePeriod',
      mono: true,
      placeholder: '1h',
      help: '15m to 7d, such as 30m, 1h or 1d. Leave empty to use the default assistant wake period.',
    },
    {
      key: 'wakePrompt',
      label: 'Check-in prompt',
      kind: 'textarea',
      rows: 3,
      maxLength: WAKE_PROMPT_MAX_LENGTH,
      requires: 'wakePeriod',
    },
    { key: 'timezone', label: 'Time zone', kind: 'text', rule: 'timezone', placeholder: 'Australia/Sydney' },
  ],
};

/** The personal default. The caller supplies the profiles a person may pick. */
export function defaultSection(options: readonly SectionOption[]): ProfileSectionDefinition {
  return {
    id: 'default',
    title: 'Personal default',
    description: 'The profile a new session starts with when nothing else asks for one.',
    fields: [
      {
        key: 'defaultProfile',
        label: 'Default profile',
        kind: 'select',
        options,
        clearLabel: 'No personal default',
        help: 'A repository or plugin can still choose its own default.',
      },
    ],
  };
}

/** Localize fixed editor metadata at render time, preserving field keys, values and custom options. */
export function profileSectionCopy(section: ProfileSectionDefinition, t: typeof Translate): ProfileSectionDefinition {
  const copy: Record<
    ProfileSectionId,
    { title: string; description: string; fields: Record<string, Partial<SectionField>> }
  > = {
    identity: {
      title: t('profile.section.identity', 'Identity'),
      description: t(
        'profile.section.howThisProfileIsNamedAndSoundsRoleContactAnd',
        'How this profile is named and sounds. Role, contact and avatar stay as they are.',
      ),
      fields: {
        displayName: { label: t('profile.section.displayName', 'Display name') },
        voice: {
          label: t('profile.section.voice', 'Voice'),
          help: t('profile.section.theVoiceNameYourDeviceSpeaksWith', 'The voice name your device speaks with.'),
        },
        voiceRate: {
          label: t('profile.section.voiceRate', 'Voice rate'),
          help: t(
            'profile.section.wordsPerMinuteLeaveEmptyToUseYourUsualVoice',
            'Words per minute. Leave empty to use your usual voice settings.',
          ),
        },
      },
    },
    persona: {
      title: t('profile.section.persona', 'Persona'),
      description: t(
        'profile.section.theInstructionsThisProfileStartsEverySessionWithSavedTo',
        'The instructions this profile starts every session with. Saved to SOUL.md.',
      ),
      fields: { persona: { label: t('profile.section.persona', 'Persona') } },
    },
    playbook: {
      title: t('profile.section.playbook', 'Playbook'),
      description: t(
        'profile.section.howThisProfileWorksSavedAsPlainTextToAGENTS',
        'How this profile works. Saved as plain text to AGENTS.md.',
      ),
      fields: { playbook: { label: t('profile.section.playbook', 'Playbook') } },
    },
    settings: {
      title: t('profile.section.startsWith', 'Starts with'),
      description: t(
        'profile.section.whatANewSessionUsingThisProfileBeginsWith',
        'What a new session using this profile begins with.',
      ),
      fields: {
        preset: { label: t('profile.section.preset', 'Preset') },
        domains: {
          label: t('profile.section.domains', 'Domains'),
          help: t('profile.section.separateWithCommas', 'Separate with commas.'),
        },
        wakePeriod: {
          label: t('profile.section.checkInEvery', 'Check in every'),
          help: t(
            'profile.section.15mTo7dSuchAs30m6hOr1dLeave',
            '15m to 7d, such as 30m, 1h or 1d. Leave empty to use the default assistant wake period.',
          ),
        },
        wakePrompt: { label: t('profile.section.checkInPrompt', 'Check-in prompt') },
        timezone: { label: t('profile.section.timeZone', 'Time zone') },
      },
    },
    default: {
      title: t('profile.section.personalDefault', 'Personal default'),
      description: t(
        'profile.section.theProfileANewSessionStartsWithWhenNothingElse',
        'The profile a new session starts with when nothing else asks for one.',
      ),
      fields: {
        defaultProfile: {
          label: t('profile.section.defaultProfile', 'Default profile'),
          clearLabel: t('profile.section.noPersonalDefault', 'No personal default'),
          help: t(
            'profile.section.aRepositoryOrPluginCanStillChooseItsOwnDefault',
            'A repository or plugin can still choose its own default.',
          ),
        },
      },
    },
  };
  const localized = copy[section.id];
  return {
    ...section,
    title: localized.title,
    description: localized.description,
    fields: section.fields.map((field) => ({ ...field, ...localized.fields[field.key] })),
  };
}
