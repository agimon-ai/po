import type { t as Translate } from '@agimon-ai/po-core/web';

import type { PersonProfile } from '../../../types/personProfile';

export const myProfileFields = [
  { key: 'name', label: 'Name', placeholder: 'What should Po call you?', limit: 80 },
  {
    key: 'occupation',
    label: 'Job or occupation',
    placeholder: 'What do you do?',
    limit: 120,
    help: 'Describes your work, not your team access role.',
  },
  { key: 'objective', label: 'Objective', placeholder: 'What would you like help with?', limit: 240, rows: 2 },
  { key: 'aboutMe', label: 'About me', placeholder: 'What would you like Po to know?', limit: 400, rows: 3 },
] as const;
export const profileDisclosure =
  'Stored on this host. To use it on every host, add it to your Global settings on your account site. Agents can see your profile. Changes reach the next turn.';
export const globalProfileDisclosure =
  'Synced from your Global settings to every host you allow. Agents can see your profile. Your picture stays on this host.';
export const globalFieldsNote =
  'Your name, job, objective and about me come from your Global settings. Edit them on your account site.';
export const memoryDisclosure =
  'In a shared conversation, people share memory access: anyone who can send a message can ask the agent to read or change any participant’s user memory. Memory is not loaded automatically.';
export const profileStateCopy = {
  saving: 'Saving your profile…',
  validation: 'Enter a name before saving.',
  conflict: 'Your profile changed on another device. Your draft is kept here. Review the latest version before saving.',
  unavailable: 'This host’s profile is unavailable. Reconnect to this host and try again.',
  loading: 'Loading your profile from this host…',
};
export interface MyProfileDraft {
  name: string;
  occupation: string;
  objective: string;
  aboutMe: string;
}
export type MyProfileStatus = 'idle' | 'loading' | 'unavailable' | 'saving' | 'conflict' | 'failed' | 'saved';
export function personDraft(profile: PersonProfile): MyProfileDraft {
  return { name: profile.name, occupation: profile.role, objective: profile.objective, aboutMe: profile.aboutMe };
}
export function validateMyProfile(draft: MyProfileDraft, t: typeof Translate, requireName = true): string | undefined {
  if (requireName && !draft.name.trim()) return t('profile.person.validation', 'Enter a name before saving.');
  const field = myProfileFields.find((field) => draft[field.key].length > field.limit);
  return field
    ? t('profile.person.tooLong', '{label} must be at most {limit} characters.', {
        label: myProfileCopy(t).myProfileFields.find((candidate) => candidate.key === field.key)?.label ?? field.label,
        limit: field.limit,
      })
    : undefined;
}
export interface MyProfileProps {
  embedded?: boolean;
  draft: MyProfileDraft;
  status: MyProfileStatus;
  picking?: boolean;
  invalid?: boolean;
  prefilled?: boolean;
  /** Text fields come from Global settings: shown read-only, while the avatar stays editable here. */
  synced?: boolean;
  accountBacked?: boolean;
  dirty?: boolean;
  avatar?: string | null;
  avatarUnavailable?: boolean;
  avatarError?: boolean;
  message?: string;
  notice?: string;
  latest?: PersonProfile;
  canKeepDraft?: boolean;
  onChange: (key: keyof MyProfileDraft, value: string) => void;
  onSave: () => void;
  onRetry: () => void;
  onReviewLatest: () => void;
  onKeepDraft: () => void;
  onUseLatest: () => void;
  onChooseImage?: () => void;
  onRemoveImage: () => void;
}

/** Resolve fixed account copy at render time, not when the module loads. */
export function myProfileCopy(t: typeof Translate) {
  const myProfileFields = [
    {
      key: 'name',
      label: t('profile.person.name', 'Name'),
      placeholder: t('profile.person.whatShouldPoCallYou', 'What should Po call you?'),
      limit: 80,
    },
    {
      key: 'occupation',
      label: t('profile.person.jobOrOccupation', 'Job or occupation'),
      placeholder: t('profile.person.whatDoYouDo', 'What do you do?'),
      limit: 120,
      help: t(
        'profile.person.describesYourWorkNotYourTeamAccessRole',
        'Describes your work, not your team access role.',
      ),
    },
    {
      key: 'objective',
      label: t('profile.person.objective', 'Objective'),
      placeholder: t('profile.person.whatWouldYouLikeHelpWith', 'What would you like help with?'),
      limit: 240,
      rows: 2,
    },
    {
      key: 'aboutMe',
      label: t('profile.person.aboutMe', 'About me'),
      placeholder: t('profile.person.whatWouldYouLikePoToKnow', 'What would you like Po to know?'),
      limit: 400,
      rows: 3,
    },
  ] as const;
  const profileDisclosure = t(
    'profile.person.storedOnThisHostToUseItOn',
    'Stored on this host. To use it on every host, add it to your Global settings on your account site. Agents can see your profile. Changes reach the next turn.',
  );
  const globalProfileDisclosure = t(
    'profile.person.syncedFromYourGlobalSettingsToEveryHost',
    'Synced from your Global settings to every host you allow. Agents can see your profile. Your picture stays on this host.',
  );
  const globalFieldsNote = t(
    'profile.person.yourNameJobObjectiveAndAboutMeCome',
    'Your name, job, objective and about me come from your Global settings. Edit them on your account site.',
  );
  const memoryDisclosure = t(
    'profile.person.inASharedConversationPeopleShareMemoryAccess',
    'In a shared conversation, people share memory access: anyone who can send a message can ask the agent to read or change any participant’s user memory. Memory is not loaded automatically.',
  );
  const profileStateCopy = {
    saving: t('profile.person.savingYourProfile', 'Saving your profile…'),
    validation: t('profile.person.enterANameBeforeSaving', 'Enter a name before saving.'),
    conflict: t(
      'profile.person.yourProfileChangedOnAnotherDeviceYourDraft',
      'Your profile changed on another device. Your draft is kept here. Review the latest version before saving.',
    ),
    unavailable: t(
      'profile.person.thisHostSProfileIsUnavailableReconnectTo',
      'This host’s profile is unavailable. Reconnect to this host and try again.',
    ),
    loading: t('profile.person.loadingYourProfileFromThisHost', 'Loading your profile from this host…'),
  };

  return {
    myProfileFields,
    profileDisclosure,
    globalProfileDisclosure,
    globalFieldsNote,
    memoryDisclosure,
    profileStateCopy,
  };
}
