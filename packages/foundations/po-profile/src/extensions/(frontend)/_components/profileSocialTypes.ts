import type { t as Translate } from '@agimon-ai/po-core/web';

import type { ManagementProfileDetail } from '../../../types/profileManagement';
import type { ProfileOverview } from './profileViewTypes';

export interface SocialMemoryItem {
  id: string;
  text: string;
  origin: 'user' | 'learned';
  age: string;
}

export interface LockedFieldReason {
  reason: 'locked' | 'shortened';
  file?: string;
}

export type LockedFieldKey = keyof EditProfileValues;
export type LockedFields = Partial<Record<LockedFieldKey, LockedFieldReason>>;

export interface SocialProfileItem extends ProfileOverview {
  objectives?: ManagementProfileDetail['objectives'];
  routines?: ManagementProfileDetail['routines'];
  bio: string;
  avatarTint: 'green' | 'blue' | 'violet' | 'teal';
  activeState?: 'running' | 'waiting' | 'done';
  activeSummary?: string;
  activeSessionId?: string;
  checkInEnabled: boolean;
  checkInInterval?: CheckInIntervalId;
  nextCheckIn?: string;
  lockedFields?: LockedFields;
  memories: readonly SocialMemoryItem[];
}

/** `period` is the profile.yaml wake form the host saves. */
export const CHECK_IN_OPTIONS = [
  { id: '30m', label: '30m', period: '30m', periodMs: 30 * 60_000 },
  { id: '1h', label: 'Hourly', period: '1h', periodMs: 3_600_000 },
  { id: '2h', label: '2h', period: '2h', periodMs: 2 * 3_600_000 },
  { id: '6h', label: '6h', period: '6h', periodMs: 6 * 3_600_000 },
  { id: 'daily', label: 'Daily', period: '1d', periodMs: 24 * 3_600_000 },
] as const;

export type CheckInIntervalId = (typeof CHECK_IN_OPTIONS)[number]['id'];

export const DEFAULT_CHECK_IN_INTERVAL: CheckInIntervalId = '1h';

export function checkInIntervalLabel(id: CheckInIntervalId, t: typeof Translate): string {
  switch (id) {
    case '30m':
      return t('profile.checkin.thirtyMinutes', '30m');
    case '1h':
      return t('profile.checkin.hourly', 'Hourly');
    case '2h':
      return t('profile.checkin.twoHours', '2h');
    case '6h':
      return t('profile.checkin.sixHours', '6h');
    case 'daily':
      return t('profile.checkin.daily', 'Daily');
  }
}

export type SocialTab = 'about' | 'checkins' | 'memory' | 'scripts' | 'organization';

export function parseSocialTab(value: string | undefined): SocialTab {
  switch (value) {
    case 'about':
    case 'checkins':
    case 'memory':
    case 'scripts':
    case 'organization':
      return value;
    default:
      return 'about';
  }
}

export interface CheckInValues {
  enabled: boolean;
  interval: CheckInIntervalId;
  prompt: string;
}

export interface EditProfileValues {
  displayName: string;
  bio: string;
  style: string;
  routine: string;
  voice: string;
  voiceRate: string;
  domains: string;
}

export interface NewProfileValues {
  displayName: string;
  alias: string;
  preset: string;
  routine: string;
  /** Absent: the profile only answers when messaged. */
  checkIn?: CheckInIntervalId;
}

/** A save answers an error to show, or undefined when it worked. */
export type SaveResult = Promise<string | undefined>;

const TINTS = ['green', 'blue', 'violet', 'teal'] as const;

/** A stable avatar tint per profile name. */
export function profileTint(name: string): SocialProfileItem['avatarTint'] {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TINTS[hash % TINTS.length] ?? 'green';
}

export function socialHandle(name: string): string {
  return `@${name}`;
}

export function deriveProfileHandle(displayName: string): string {
  const slug = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/gu, '');
  return slug || 'new-agent';
}

type Objective = NonNullable<SocialProfileItem['objectives']>[number];

/** The target and when it applies, such as "2 sweeps daily" and its time zone, or "10 requests" and its deadline. */
export function objectiveTarget(
  { target, unit, window, deadline }: Objective,
  locale: string,
  t: typeof Translate,
): { amount: string; when: string } {
  const values = { target: new Intl.NumberFormat(locale).format(target), unit };
  if (!window) {
    const time = new Date(deadline).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
    return {
      amount: t('profile.objective.total', '{target} {unit}', values),
      when: t('profile.objective.due', 'Due {time}', { time }),
    };
  }
  const when = window.timeZone;
  switch (window.period) {
    case 'daily':
      return { amount: t('profile.objective.daily', '{target} {unit} daily', values), when };
    case 'weekly':
      return { amount: t('profile.objective.weekly', '{target} {unit} weekly', values), when };
    case 'monthly':
      return { amount: t('profile.objective.monthly', '{target} {unit} monthly', values), when };
  }
}

export function advancedSummary(profile: SocialProfileItem, t: typeof Translate): string {
  const parts: string[] = [];
  if (profile.preset) parts.push(t('profile.summary.preset', 'Preset: {preset}', { preset: profile.preset }));
  if (profile.voice) parts.push(t('profile.summary.voice', 'Voice: {voice}', { voice: profile.voice }));
  if (profile.envKeys?.length) {
    parts.push(
      profile.envKeys.length === 1
        ? t('profile.summary.secretOne', '{count} secret key', { count: profile.envKeys.length })
        : t('profile.summary.secretMany', '{count} secret keys', { count: profile.envKeys.length }),
    );
  }
  return parts.length ? parts.join(' · ') : t('profile.summary.defaults', 'Defaults');
}

export function editProfileValues(profile: SocialProfileItem): EditProfileValues {
  return {
    displayName: profile.displayName,
    bio: profile.bio,
    style: profile.persona?.find(({ file }) => file === 'SOUL.md')?.text ?? '',
    routine: profile.playbook ?? '',
    voice: profile.voice ?? '',
    voiceRate: profile.voiceRate?.toString() ?? '',
    domains: profile.domains?.join(', ') ?? '',
  };
}

/** Translate preset presentation without changing the preset id or its agent instructions. */
export function personaPresetCopy(id: string, t: typeof Translate) {
  switch (id) {
    case 'focused':
      return {
        label: t('profile.persona.focused.label', 'Focused'),
        description: t(
          'profile.persona.focused.description',
          'A precise coding partner that keeps work small and verified.',
        ),
      };
    case 'friendly':
      return {
        label: t('profile.persona.friendly.label', 'Friendly'),
        description: t(
          'profile.persona.friendly.description',
          'A warm everyday assistant that explains things plainly.',
        ),
      };
    case 'creative':
      return {
        label: t('profile.persona.creative.label', 'Creative'),
        description: t(
          'profile.persona.creative.description',
          'A marketing partner that offers fresh angles and options.',
        ),
      };
    case 'persuasive':
      return {
        label: t('profile.persona.persuasive.label', 'Persuasive'),
        description: t(
          'profile.persona.persuasive.description',
          'A sales partner that frames value and drives to the next step.',
        ),
      };
    default:
      return undefined;
  }
}
