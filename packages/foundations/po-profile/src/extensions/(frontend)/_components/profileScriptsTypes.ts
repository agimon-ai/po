import type { ManagementScript, ManagementScriptList, ManagementScriptSource } from '../../../types/profileManagement';

/** The exact sources the person reviewed. Keep this snapshot on conflict, even if the list refreshes. */
export interface ProfileScriptReview {
  readonly source: ManagementScriptSource;
  readonly permanent?: ManagementScriptSource;
}

export interface ProfileScriptsProps {
  readonly scripts?: ManagementScriptList;
  readonly loading?: boolean;
  readonly error?: boolean;
  readonly review?: ProfileScriptReview;
  readonly sourceLoading?: boolean;
  readonly sourceError?: boolean;
  readonly conflict?: boolean;
  readonly actionError?: boolean;
  readonly cleanupFailed?: boolean;
  readonly busy?: 'promote' | 'discard' | 'remove';
  readonly onOpen?: (script: ManagementScript) => void;
  readonly onClose?: () => void;
  readonly onRefresh?: () => void;
  readonly onRetrySource?: () => void;
  readonly onAction?: (action: 'promote' | 'discard' | 'remove', reviewed: ProfileScriptReview) => void | Promise<void>;
}

export function scriptGroups(scripts: ManagementScriptList, t: typeof import('@agimon-ai/po-core/web').t) {
  const sessions = [...new Set(scripts.pending.map((script) => script.session))];
  return [
    {
      title: t('profile.scripts.permanent', 'Permanent'),
      description: t(
        'profile.scripts.availableToNewSessionsOnThisProfile',
        'Available to new sessions on this profile.',
      ),
      scripts: scripts.permanent,
    },
    ...sessions.map((session) => ({
      title: t('profile.scripts.pendingGroup', 'Pending · {session}', {
        session: session ?? t('profile.scripts.unknownSession', 'Unknown session'),
      }),
      description: t(
        'profile.scripts.pendingDescription',
        'Only the saving session can import these. Promote to share with new sessions.',
      ),
      scripts: scripts.pending.filter((script) => script.session === session),
    })),
  ];
}
