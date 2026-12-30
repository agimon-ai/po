import { useT } from '@agimon-ai/po-core/web';
/**
 * A workspace's git remote panel body: how po-git reaches the remote when
 * you pull, push or rebase from this workspace's sessions in the cockpit.
 *
 * DESIGN PATTERNS:
 * - Per workspace. Worktree sessions use the setup of the workspace they
 *   belong to. A workspace with nothing set uses this machine's own git.
 * - Three choices as cards, the way the tunnel picker offers them: this
 *   machine's own git, an SSH key, or an HTTPS token. The fields a choice
 *   needs follow in one card of form rows.
 * - The token is write-only. The field is never prefilled; a saved token shows
 *   as a badge, and leaving the field empty keeps it.
 * - Form state is the reader's until they save. The owner remounts the form
 *   after a save so it starts again from what the server now holds.
 *
 * AVOID:
 * - Echoing a token back. The view the server sends has none to echo.
 */
import {
  Button,
  CheckIcon,
  Input,
  SettingsActions,
  SettingsNote,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  ShieldIcon,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';
import { useState } from 'react';

import type { GitAuthMethod, GitAuthSaveRequest, GitAuthView } from '../../../../../types/gitAuth';
import { formFromView, formProblem, saveRequestOf, type GitAuthFormState } from '../_lib/gitAuthForm';

function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-2 text-base text-po-text">
      <span>{label}</span>
      {children}
    </label>
  );
}

export interface GitAuthFormProps {
  saved: GitAuthView;
  saving: boolean;
  saveError?: string;
  savedNotice?: boolean;
  onSave: (request: GitAuthSaveRequest) => void;
}

export function GitAuthForm({ saved, saving, saveError, savedNotice = false, onSave }: GitAuthFormProps) {
  const t = useT();
  const METHODS: readonly { method: GitAuthMethod; title: string; detail: string }[] = [
    {
      method: 'none',
      title: t('git.ui.thisMachineSGit', "This machine's git"),
      detail: t(
        'git.ui.yourCredentialHelperSSHConfigAndAgentAsTheyAre',
        'Your credential helper, SSH config and agent, as they are.',
      ),
    },
    {
      method: 'ssh',
      title: t('git.ui.sshKey', 'SSH key'),
      detail: t('git.ui.aKeyFileOnThisMachineOrYourSshAgent', 'A key file on this machine, or your ssh-agent.'),
    },
    {
      method: 'https',
      title: t('git.ui.httpsToken', 'HTTPS token'),
      detail: t(
        'git.ui.aUsernameAndPersonalAccessTokenForOneHost',
        'A username and personal access token for one host.',
      ),
    },
  ];
  const [form, setForm] = useState<GitAuthFormState>(() => formFromView(saved));
  const [edited, setEdited] = useState(false);
  // Picking a method is an edit, but its empty fields are not yet a mistake to point at.
  const [typed, setTyped] = useState(false);
  const update = (patch: Partial<GitAuthFormState>): void => {
    setEdited(true);
    if (patch.method === undefined) setTyped(true);
    setForm((current) => ({ ...current, ...patch }));
  };
  const problem = formProblem(form, saved);
  const tokenSaved = saved.https?.hasToken === true && saved.https.host === form.host.trim().toLowerCase();
  const host = form.host.trim() === '' ? t('git.ui.thisHost', 'this host') : form.host.trim();
  return (
    <SettingsSection data-testid="git-auth-form">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('git.ui.connection', 'Connection')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'git.ui.worktreeSessionsUseTheSetupOfTheWorkspaceTheyBelongTo',
            'Worktree sessions use the setup of the workspace they belong to.',
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <div
        aria-label={t('git.ui.howGitReachesYourRemote', 'How git reaches your remote')}
        className="flex flex-col gap-3"
      >
        {METHODS.map((choice) => (
          <div
            key={choice.method}
            className={`overflow-hidden rounded-lg border ${form.method === choice.method ? 'border-po-green' : 'border-po-border-soft'}`}
          >
            <button
              type="button"
              aria-pressed={form.method === choice.method}
              disabled={saving}
              data-testid={`git-auth-method-${choice.method}`}
              onClick={() => update({ method: choice.method })}
              className={`flex w-full items-start gap-3 p-4 text-left ${form.method === choice.method ? 'bg-po-tint-green' : 'bg-po-bg'}`}
            >
              <span className="flex flex-1 flex-col gap-1">
                <span className="text-base font-semibold text-po-hi">{choice.title}</span>
                <span className="text-sm leading-relaxed text-po-dim">{choice.detail}</span>
              </span>
              {form.method === choice.method ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-po-green" /> : null}
            </button>
            {form.method === choice.method && form.method === 'ssh' ? (
              <div className="flex flex-col gap-3 border-t border-po-border-soft p-4">
                <Field label={t('git.ui.keyPath', 'Key path')}>
                  <Input
                    data-testid="git-auth-key-path"
                    value={form.keyPath}
                    placeholder="~/.ssh/id_ed25519" // no-untranslated-jsx: ignore - sample file path
                    spellCheck={false}
                    disabled={saving}
                    onChange={(event) => update({ keyPath: event.target.value })}
                    className="font-mono"
                  />
                </Field>
                <p className="text-sm leading-relaxed text-po-dim">
                  {t(
                    'git.ui.leaveBlankToUseSSHConfigAndSshAgentPassphrasesNeedSshAgentTrustAnUnknownHostInATerminalFirst',
                    'Leave blank to use SSH config and ssh-agent. Passphrases need ssh-agent. Trust an unknown host in a terminal first.',
                  )}
                </p>
              </div>
            ) : null}
            {form.method === choice.method && form.method === 'https' ? (
              <div className="flex flex-col gap-4 border-t border-po-border-soft p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label={t('git.ui.host', 'Host')}>
                    <Input
                      data-testid="git-auth-host"
                      value={form.host}
                      spellCheck={false}
                      disabled={saving}
                      onChange={(event) => update({ host: event.target.value })}
                      className="font-mono"
                    />
                  </Field>
                  <Field label={t('git.ui.username', 'Username')}>
                    <Input
                      data-testid="git-auth-username"
                      value={form.username}
                      autoComplete="username"
                      spellCheck={false}
                      disabled={saving}
                      onChange={(event) => update({ username: event.target.value })}
                    />
                  </Field>
                </div>
                <Field
                  label={
                    <>
                      {t('git.ui.token', 'Token')}{' '}
                      {tokenSaved ? (
                        <span data-testid="git-auth-token-saved" className="ml-2 text-sm text-po-green">
                          {t('git.ui.aTokenIsSaved', 'A token is saved')}
                        </span>
                      ) : null}
                    </>
                  }
                >
                  <Input
                    data-testid="git-auth-token"
                    type="password"
                    value={form.token}
                    autoComplete="new-password"
                    placeholder={
                      tokenSaved
                        ? t('git.ui.leaveBlankToKeepIt', 'Leave blank to keep it')
                        : t('git.ui.personalAccessToken', 'Personal access token')
                    }
                    disabled={saving}
                    onChange={(event) => update({ token: event.target.value })}
                  />
                </Field>
                <p className="text-sm text-po-dim">
                  {t('git.ui.sentOnlyTo', 'Sent only to')} <span className="font-mono">{host}</span>
                  {t('git.ui.otherHostsUseThisMachineSGit', ". Other hosts use this machine's git.")}
                </p>
              </div>
            ) : null}
          </div>
        ))}
      </div>
      <SettingsNote className="flex items-start gap-2 leading-relaxed">
        <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>
          {t(
            'git.ui.onlyCockpitPullPushAndRebaseUseTheseCredentialsNotTheAgent',
            'Only cockpit pull, push and rebase use these credentials, not the agent.',
          )}
          <br />
          {/* no-untranslated-jsx: ignore - file path */}
          {t('git.ui.storedIn', 'Stored in')} <span className="font-mono">~/.po/git/credentials.json</span>
          {t('git.ui.readableOnlyByYou', ', readable only by you.')}
        </span>
      </SettingsNote>
      <SettingsActions className="gap-4">
        <Button
          variant="primary"
          data-testid="git-auth-save"
          disabled={!edited || problem !== undefined || saving}
          loading={saving}
          loadingLabel={t('git.ui.savingPending', 'Saving...')}
          onClick={() => {
            if (edited && !saving && problem === undefined) onSave(saveRequestOf(form));
          }}
        >
          {t('git.ui.saveConnection', 'Save connection')}
        </Button>
        {savedNotice && !edited && problem === undefined && saveError === undefined ? (
          <span data-testid="git-auth-saved" className="text-sm text-po-green">
            {t('git.ui.saved', 'Saved.')}
          </span>
        ) : null}
      </SettingsActions>
      {typed && problem !== undefined ? (
        <p data-testid="git-auth-problem" className="text-sm text-po-red">
          {problem}
        </p>
      ) : null}
      {saveError !== undefined ? (
        <p role="alert" data-testid="git-auth-error" className="text-sm text-po-red">
          {saveError}
        </p>
      ) : null}
    </SettingsSection>
  );
}
