import type { t as Translate } from '@agimon-ai/po-core/web';

import type { ProfileSectionId } from './profileSectionTypes';

export interface ProfileRow {
  name: string;
  displayName: string;
  role?: string;
  icon?: string;
  source: string;
}

export interface ProfileOverview extends ProfileRow {
  contact?: string;
  readOnlyReason?: string;
  persona?: readonly { file: string; text: string }[];
  playbook?: string;
  preset?: string;
  domains?: readonly string[];
  checkIn?: string;
  checkInPrompt?: string;
  voice?: string;
  voiceRate?: number;
  timezone?: string;
  envKeys?: readonly string[];
}

export interface ProfileDefault {
  name?: string;
  displayName: string;
  source: string;
}

export interface ProfileTileProps {
  profiles?: readonly ProfileRow[];
  defaultProfile?: ProfileDefault;
  unavailable?: boolean;
  onOpen: () => void;
}
export interface ProfilesViewProps {
  scope: string;
  profiles?: readonly ProfileRow[];
  unavailable?: boolean;
  defaultProfile?: ProfileDefault;
  selected?: ProfileOverview;
  /** Present when a profile is selected and its detail is still loading or failed to load. */
  detailState?: 'loading' | 'failed';
  onRetryDetail?: () => void;
  onSelect: (name: string) => void;
  onBack: () => void;
  onRetry?: () => void;
  onCreate?: () => void;
  onEditDefault?: () => void;
  editActions?: Partial<Record<Exclude<ProfileSectionId, 'default'>, () => void>>;
  /** The host already supplies the page title. */
  hideTitle?: boolean;
}

export function profileFacts(profile: ProfileOverview, t?: typeof Translate) {
  return [
    [t?.('profile.fact.preset', 'Starting preset') ?? 'Starting preset', profile.preset],
    [
      t?.('profile.fact.domains', 'Starting domains') ?? 'Starting domains',
      profile.domains?.join(', ') || (profile.domains ? (t?.('profile.fact.none', 'None') ?? 'None') : undefined),
    ],
    [t?.('profile.fact.checkins', 'Check-ins') ?? 'Check-ins', profile.checkIn],
    [t?.('profile.fact.prompt', 'Check-in prompt') ?? 'Check-in prompt', profile.checkInPrompt],
    [t?.('profile.fact.voice', 'Voice') ?? 'Voice', profile.voice],
    [t?.('profile.fact.voiceRate', 'Voice rate') ?? 'Voice rate', profile.voiceRate?.toString()],
    [t?.('profile.fact.timezone', 'Timezone') ?? 'Timezone', profile.timezone],
    [
      t?.('profile.fact.environment', 'Environment keys') ?? 'Environment keys',
      profile.envKeys?.length
        ? (t?.('profile.fact.environmentSet', '{count} set, values hidden', { count: profile.envKeys.length }) ??
          `${profile.envKeys.length} set, values hidden`)
        : undefined,
    ],
  ] as const;
}
