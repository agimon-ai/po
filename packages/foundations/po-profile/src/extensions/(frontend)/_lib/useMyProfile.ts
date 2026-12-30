import type { t as Translate } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import type { PersonProfile } from '../../../types/personProfile';
import {
  personDraft,
  validateMyProfile,
  type MyProfileDraft,
  type MyProfileProps,
} from '../_components/myProfileTypes';
import { saveMyProfile, type MyProfileApi } from './myProfileApi';

interface ProfileState {
  api?: MyProfileApi;
  baseline?: PersonProfile;
  draft: MyProfileDraft;
  avatar: string | null;
  status: MyProfileProps['status'];
  invalid?: boolean;
  message?: string;
  notice?: string;
  latest?: PersonProfile;
  picking?: boolean;
  avatarError?: boolean;
}
const emptyDraft: MyProfileDraft = { name: '', occupation: '', objective: '', aboutMe: '' };

export function useMyProfile(
  api: MyProfileApi,
  t: typeof Translate,
  pickAvatar?: (accountBacked?: boolean) => Promise<string | null>,
): MyProfileProps {
  const [state, setState] = useState<ProfileState>({ draft: emptyDraft, avatar: null, status: 'loading' });
  const lifetime = useRef<{ api: MyProfileApi; abort: AbortController } | undefined>(undefined);
  const busy = useRef(false);
  useEffect(() => {
    const owner = { api, abort: new AbortController() };
    lifetime.current = owner;
    busy.current = true;
    setState({ api, draft: emptyDraft, avatar: null, status: 'loading' });
    void api
      .me({ signal: owner.abort.signal })
      .then((result) => {
        if (owner.abort.signal.aborted) return;
        busy.current = false;
        setState(
          result.ok
            ? {
                api,
                baseline: result.data,
                draft: personDraft(result.data),
                avatar: result.data.avatar ?? null,
                status: 'idle',
              }
            : { api, draft: emptyDraft, avatar: null, status: 'unavailable' },
        );
      })
      .catch(() => {
        if (owner.abort.signal.aborted) return;
        busy.current = false;
        setState({ api, draft: emptyDraft, avatar: null, status: 'unavailable' });
      });
    return () => {
      owner.abort.abort();
      if (lifetime.current === owner) lifetime.current = undefined;
    };
  }, [api]);

  const current = state.api === api ? state : { draft: emptyDraft, avatar: null, status: 'loading' as const };
  const activeOwner = () => {
    const owner = lifetime.current;
    return owner?.api === api && !owner.abort.signal.aborted ? owner : undefined;
  };
  const load = async (review: boolean) => {
    const owner = activeOwner();
    if (!owner || busy.current) return;
    busy.current = true;
    setState((previous) => ({
      ...previous,
      notice: review
        ? t('profile.error.loadingTheLatestVersionYourDraftIsKept', 'Loading the latest version. Your draft is kept.')
        : undefined,
      status: review ? 'conflict' : 'loading',
    }));
    try {
      const result = await api.me({ signal: owner.abort.signal });
      if (owner.abort.signal.aborted) return;
      if (result.ok)
        setState((previous) =>
          review
            ? {
                ...previous,
                latest: result.data,
                notice: undefined,
                message:
                  previous.baseline?.id !== result.data.id
                    ? t(
                        'profile.error.yourSignedInProfileChangedYourPreviousDraftIsKept',
                        'Your signed-in profile changed. Your previous draft is kept here. Use the latest profile to continue.',
                      )
                    : previous.message,
              }
            : {
                api,
                baseline: result.data,
                draft: personDraft(result.data),
                avatar: result.data.avatar ?? null,
                status: 'idle',
              },
        );
      else
        setState((previous) => ({
          ...previous,
          status: review ? 'conflict' : 'unavailable',
          notice: review
            ? t(
                'profile.error.couldNotLoadTheLatestVersionYourDraftIsKept',
                'Could not load the latest version. Your draft is kept. Try again.',
              )
            : undefined,
        }));
    } catch {
      if (!owner.abort.signal.aborted)
        setState((previous) => ({
          ...previous,
          status: review ? 'conflict' : 'unavailable',
          notice: t('profile.error.couldNotReachThisHostTryAgain', 'Could not reach this host. Try again.'),
        }));
    } finally {
      if (!owner.abort.signal.aborted) busy.current = false;
    }
  };
  const save = async () => {
    const owner = activeOwner();
    if (!owner || busy.current || state.api !== api || !state.baseline || state.status === 'conflict') return;
    const message =
      state.baseline.source === 'global'
        ? undefined
        : validateMyProfile(state.draft, t, state.baseline.source !== 'account');
    if (message) {
      setState((previous) => ({ ...previous, invalid: !state.draft.name.trim(), status: 'failed', message }));
      return;
    }
    busy.current = true;
    setState((previous) => ({
      ...previous,
      status: 'saving',
      message: undefined,
      notice: undefined,
      avatarError: false,
    }));
    const result = await saveMyProfile(t, api, state.baseline, state.draft, state.avatar, owner.abort.signal);
    if (owner.abort.signal.aborted) return;
    busy.current = false;
    setState((previous) =>
      result.kind === 'saved'
        ? {
            api,
            baseline: result.profile,
            draft: personDraft(result.profile),
            avatar: result.profile.avatar ?? null,
            status: 'saved',
            notice:
              result.profile.source === 'account'
                ? t('cloudSettings.profile.saved', 'Saved. Changes reach new sessions.')
                : t('profile.error.yourProfileWasSavedOnThisHost', 'Your profile was saved on this host.'),
          }
        : {
            ...previous,
            baseline: result.committed ?? previous.baseline,
            status: result.kind,
            message: result.message,
          },
    );
  };
  const choose = async () => {
    const owner = activeOwner();
    if (
      !owner ||
      busy.current ||
      !pickAvatar ||
      !state.baseline ||
      (state.status === 'conflict' && state.baseline.source !== 'account')
    )
      return;
    busy.current = true;
    setState((previous) => ({ ...previous, picking: true }));
    try {
      const avatar = await pickAvatar(state.baseline.source === 'account');
      if (owner.abort.signal.aborted) return;
      if (avatar !== null)
        setState((previous) => ({
          ...previous,
          avatar,
          avatarError: false,
          status: previous.status === 'conflict' ? 'conflict' : 'idle',
          message: undefined,
          notice: t('profile.error.imageSelectedSaveProfileToApplyIt', 'Image selected. Save profile to apply it.'),
        }));
    } catch (error) {
      if (!owner.abort.signal.aborted)
        setState((previous) => ({
          ...previous,
          status: 'failed',
          avatarError: true,
          message:
            error instanceof Error
              ? error.message
              : t('profile.error.couldNotChooseAnImageTryAgain', 'Could not choose an image. Try again.'),
        }));
    } finally {
      if (!owner.abort.signal.aborted) {
        busy.current = false;
        setState((previous) => ({ ...previous, picking: false }));
      }
    }
  };
  const dirty =
    !!state.baseline &&
    ((Object.keys(emptyDraft) as (keyof MyProfileDraft)[]).some(
      (key) => state.draft[key] !== personDraft(state.baseline!)[key],
    ) ||
      state.avatar !== (state.baseline.avatar ?? null));
  return {
    ...current,
    accountBacked: state.baseline?.source === 'account',
    dirty,
    synced: state.api === api && state.baseline?.source === 'global',
    avatarUnavailable: !pickAvatar,
    canKeepDraft: !state.latest || state.latest.id === state.baseline?.id,
    onChange: (key, value) => {
      if (!busy.current && state.api === api && (state.status !== 'conflict' || state.baseline?.source === 'account'))
        setState((previous) => ({
          ...previous,
          draft: { ...previous.draft, [key]: value },
          invalid: key === 'name' ? false : previous.invalid,
          status: previous.status === 'conflict' ? 'conflict' : 'idle',
          message: previous.status === 'conflict' ? previous.message : undefined,
          notice: undefined,
        }));
    },
    onSave: () => {
      void save();
    },
    onRetry: () => {
      void load(false);
    },
    onReviewLatest: () => {
      void load(true);
    },
    onKeepDraft: () => {
      if (!busy.current && state.latest && state.latest.id === state.baseline?.id)
        setState((previous) => ({
          ...previous,
          baseline: state.latest,
          latest: undefined,
          status: 'idle',
          message: undefined,
          notice: t(
            'profile.error.latestVersionReviewedSaveProfileToApplyYourDraftOver',
            'Latest version reviewed. Save profile to apply your draft over it.',
          ),
        }));
    },
    onUseLatest: () => {
      if (!busy.current && state.latest)
        setState({
          api,
          baseline: state.latest,
          draft: personDraft(state.latest),
          avatar: state.latest.avatar ?? null,
          status: 'idle',
          notice: t(
            'profile.error.latestVersionLoadedYourPreviousDraftWasReplaced',
            'Latest version loaded. Your previous draft was replaced.',
          ),
        });
    },
    onChooseImage: pickAvatar
      ? () => {
          void choose();
        }
      : undefined,
    onRemoveImage: () => {
      if (!busy.current && (state.status !== 'conflict' || state.baseline?.source === 'account'))
        setState((previous) => ({
          ...previous,
          avatar: null,
          avatarError: false,
          status: previous.status === 'conflict' ? 'conflict' : 'idle',
          notice: t('profile.avatar.removedFromDraft', 'Image removed from your draft. Save profile to apply it.'),
        }));
    },
  };
}
