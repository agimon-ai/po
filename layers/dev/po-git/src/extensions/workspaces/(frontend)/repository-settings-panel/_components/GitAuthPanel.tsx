import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
/**
 * A workspace's git remote panel: loads that workspace's saved auth and saves a
 * new one. Lives under settings, in the repository section the host scopes.
 *
 * DESIGN PATTERNS:
 * - Per workspace. The host hands the selected repository; its opaque id is
 *   the only thing sent, and the hub resolves it to an admitted root. A
 *   browser never names a path.
 * - Reads through the host's sealed request and writes through its step-up
 *   request, so a remote device proves itself with a passkey before it can
 *   change credentials. The URLs come from the generated client.
 * - After a save the form remounts from what the server returned, which is how
 *   the token field empties and the "token saved" badge appears.
 */
import {
  Button,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Spinner,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';

import { api } from '../../../../../../generated/client';
import type { GitAuthSaveRequest, GitAuthView } from '../../../../../types/gitAuth';
import { GitAuthForm } from './GitAuthForm';

function isAuthView(value: unknown): value is GitAuthView {
  return (
    typeof value === 'object' &&
    value !== null &&
    ['none', 'ssh', 'https'].includes(String((value as { method?: unknown }).method))
  );
}

function errorOf(body: unknown, status: number): string {
  return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error
    : t('git.request.status', 'The cockpit answered {status}.', { status });
}

/** The one-row card every non-form state of this panel is told in. */
function StateCard({
  testId,
  title,
  children,
  action,
}: {
  testId: string;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <SettingsCard data-testid={testId}>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>{title}</SettingsRowTitle>
          <SettingsRowDescription>{children}</SettingsRowDescription>
        </SettingsRowText>
        {action}
      </SettingsRow>
    </SettingsCard>
  );
}

export function GitAuthPanel({ repository, request, requestWithStepUp }: RepositorySettingsPanelProps) {
  const t = useT();
  const repositoryId = repository?.id;
  const [loaded, setLoaded] = useState<{ repositoryId: string; saved: GitAuthView }>();
  const [loadError, setLoadError] = useState<{ repositoryId: string; error: string }>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [savedNotice, setSavedNotice] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (repositoryId === undefined) return;
    let stale = false;
    request(api.workspace(repositoryId).auth.url({ query: { repositoryId } }))
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => undefined);
        if (stale) return;
        if (response.ok && isAuthView(body)) setLoaded({ repositoryId, saved: body });
        else setLoadError({ repositoryId, error: errorOf(body, response.status) });
      })
      .catch(() => {
        if (!stale)
          setLoadError({ repositoryId, error: t('git.ui.theCockpitIsUnreachable', 'The cockpit is unreachable.') });
      });
    return () => {
      stale = true;
    };
  }, [repositoryId, request, attempt, t]);

  if (repository === null || repositoryId === undefined) {
    return (
      <StateCard testId="git-auth-no-repository" title={t('git.ui.noRepositoryPicked', 'No repository picked')}>
        {t(
          'git.ui.gitRemoteAccessIsSetPerWorkspacePickOneAbove',
          'Git remote access is set per workspace. Pick one above.',
        )}
      </StateCard>
    );
  }

  const save = async (next: GitAuthSaveRequest): Promise<void> => {
    setSaving(true);
    setSaveError(undefined);
    setSavedNotice(false);
    try {
      const response = await requestWithStepUp(api.workspace(repositoryId).saveAuth.url({ query: { repositoryId } }), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      const body: unknown = await response.json().catch(() => undefined);
      if (response.ok && isAuthView(body)) {
        setLoaded({ repositoryId, saved: body });
        setGeneration((current) => current + 1);
        setSavedNotice(true);
      } else {
        setSaveError(errorOf(body, response.status));
      }
    } catch {
      setSaveError(t('git.ui.theCockpitIsUnreachable', 'The cockpit is unreachable.'));
    } finally {
      setSaving(false);
    }
  };

  if (loadError?.repositoryId === repositoryId) {
    return (
      <div role="alert" data-testid="git-auth-load-error">
        <StateCard
          testId="git-auth-load-error-card"
          title={t(
            'git.ui.poCouldnTReadThisWorkspaceSGitSettingsJustNow',
            "Po couldn't read this workspace's git settings just now",
          )}
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setLoadError(undefined);
                setAttempt((current) => current + 1);
              }}
            >
              {t('git.ui.tryAgain', 'Try again')}
            </Button>
          }
        >
          {loadError.error} {t('git.ui.nothingHasChanged', 'Nothing has changed.')}
        </StateCard>
      </div>
    );
  }
  if (loaded?.repositoryId !== repositoryId) {
    return (
      <StateCard testId="git-auth-loading" title={t('git.ui.readingGitSettings', 'Reading git settings')}>
        <span className="inline-flex items-center gap-2">
          <Spinner className="size-3 text-po-faint" label={t('git.ui.loadingGitSettings', 'Loading git settings')} />
          {t('git.ui.thisTakesAMoment', 'This takes a moment.')}
        </span>
      </StateCard>
    );
  }
  return (
    <GitAuthForm
      key={`${repositoryId}-${String(generation)}`}
      saved={loaded.saved}
      saving={saving}
      savedNotice={savedNotice}
      onSave={(next) => void save(next)}
      {...(saveError === undefined ? {} : { saveError })}
    />
  );
}
