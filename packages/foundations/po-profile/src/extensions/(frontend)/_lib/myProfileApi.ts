import type { ApiScopeClient, t as Translate } from '@agimon-ai/po-core/web';

import type { routes } from '../../../types/apiRoutes';
import type { PersonProfile, UpdatePersonAvatar, UpdatePersonProfile } from '../../../types/personProfile';
import { personDraft, validateMyProfile, type MyProfileDraft } from '../_components/myProfileTypes';

export type MyProfileApi = Pick<ApiScopeClient<typeof routes>, 'me' | 'updateMe' | 'updateMyAvatar'>;
export type MyProfileSaveResult =
  | { kind: 'saved'; profile: PersonProfile }
  | { kind: 'failed' | 'conflict'; committed?: PersonProfile; message: string };

/** Each successful write advances the same revision. A failed second write is not a successful save. */
export async function saveMyProfile(
  t: typeof Translate,
  api: MyProfileApi,
  baseline: PersonProfile,
  draft: MyProfileDraft,
  avatar: string | null,
  signal?: AbortSignal,
): Promise<MyProfileSaveResult> {
  // Global settings own the text of a synced profile, so only the host's avatar is saved here.
  const invalid = baseline.source === 'global' ? undefined : validateMyProfile(draft, t, baseline.source !== 'account');
  if (invalid) return { kind: 'failed', message: invalid };
  let current = baseline;
  let committed: PersonProfile | undefined;
  const previous = personDraft(baseline);
  const textChanged = (Object.keys(previous) as (keyof MyProfileDraft)[]).some((key) => draft[key] !== previous[key]);
  try {
    if (textChanged) {
      const body: UpdatePersonProfile = {
        name: draft.name,
        role: draft.occupation,
        objective: draft.objective,
        aboutMe: draft.aboutMe,
        expectedRevision: current.revision,
        expectedProfileId: baseline.id,
        ...(baseline.source === 'account' ? { expectedHash: current.hash } : {}),
      };
      const result = await api.updateMe({ body, signal });
      if (!result.ok)
        return {
          kind: result.status === 409 ? 'conflict' : 'failed',
          message:
            result.status === 409
              ? t(
                  'profile.person.conflict',
                  'Your profile changed on another device. Your draft is kept here. Review the latest version before saving.',
                )
              : t(
                  'profile.person.saveUnconfirmed',
                  'Could not confirm your profile was saved. Your draft is kept. Try again or review the latest version.',
                ),
        };
      current = result.data;
      committed = current;
    }
    if (avatar !== (baseline.avatar ?? null)) {
      const body: UpdatePersonAvatar = {
        avatar,
        expectedRevision: current.revision,
        expectedProfileId: baseline.id,
        ...(baseline.source === 'account' ? { expectedHash: current.hash } : {}),
      };
      const result = await api.updateMyAvatar({ body, signal });
      if (!result.ok)
        return {
          kind: result.status === 409 ? 'conflict' : 'failed',
          committed,
          message:
            result.status === 409
              ? committed
                ? t(
                    'profile.person.avatarConflictPartial',
                    'Your text was saved. Could not confirm your avatar was saved. Your chosen image is kept here. The profile changed. Review the latest version before saving.',
                  )
                : t(
                    'profile.person.avatarConflict',
                    'Could not confirm your avatar was saved. Your chosen image is kept here. The profile changed. Review the latest version before saving.',
                  )
              : committed
                ? t(
                    'profile.person.avatarFailedPartial',
                    'Your text was saved. Could not confirm your avatar was saved. Your chosen image is kept here. Try again or review the latest version.',
                  )
                : t(
                    'profile.person.avatarFailed',
                    'Could not confirm your avatar was saved. Your chosen image is kept here. Try again or review the latest version.',
                  ),
        };
      current = result.data;
    }
    return { kind: 'saved', profile: current };
  } catch {
    return {
      kind: 'failed',
      committed,
      message: committed
        ? t(
            'profile.person.remainingPartial',
            'Your text was saved. Could not confirm the remaining changes were saved. Your draft is kept. Review the latest version before retrying.',
          )
        : t(
            'profile.person.remaining',
            'Could not confirm the remaining changes were saved. Your draft is kept. Review the latest version before retrying.',
          ),
    };
  }
}
