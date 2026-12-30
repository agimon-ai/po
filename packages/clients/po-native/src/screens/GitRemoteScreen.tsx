import { t } from '@agimon-ai/po-core/native';
import { Badge, Button } from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useState } from 'react';

import { type GitAuthSaveRequest, type GitAuthView, readGitAuth, saveGitAuth } from '../services/settingsApi';
import { CardOption, FieldRow, Note, StateRow } from './SettingsFields';
import { ErrorLine, Group, SectionPage } from './SettingsScreen';

/*
 * How git reaches the remote for one workspace: po-git's Git remote panel on the phone. The token is
 * write-only: the host says whether one is saved, never what it is, and a save asks for Face ID.
 */

/** Read at render so the choices follow the language. */
const methods = (): readonly { value: GitAuthView['method']; title: string; detail: string }[] => [
  {
    value: 'none',
    title: t('native.git.method.none', "This machine's git"),
    detail: t(
      'native.git.method.none.detail',
      'Whatever git here already does: your credential helper, SSH config and agent.',
    ),
  },
  {
    value: 'https',
    title: t('native.git.method.https', 'HTTPS token'),
    detail: t('native.git.method.https.detail', 'A username and personal access token for one host.'),
  },
  {
    value: 'ssh',
    title: t('native.git.method.ssh', 'SSH key'),
    detail: t('native.git.method.ssh.detail', 'A key file on this machine, or your ssh-agent.'),
  },
];

export interface GitForm {
  method: GitAuthView['method'];
  host: string;
  username: string;
  token: string;
  keyPath: string;
}

export function formOf(saved: GitAuthView): GitForm {
  return {
    method: saved.method,
    host: saved.https?.host ?? 'github.com',
    username: saved.https?.username ?? '',
    token: '',
    keyPath: saved.ssh?.keyPath ?? '',
  };
}

/** What the form saves. A blank token keeps the saved one; the host refuses that when the host name changed. */
export function saveRequestOf(form: GitForm): GitAuthSaveRequest {
  if (form.method === 'https')
    return {
      method: 'https',
      host: form.host.trim(),
      username: form.username.trim(),
      ...(form.token === '' ? {} : { token: form.token }),
    };
  if (form.method === 'ssh') return { method: 'ssh', ...(form.keyPath.trim() ? { keyPath: form.keyPath.trim() } : {}) };
  return { method: 'none' };
}

export interface GitRemoteScreenProps {
  saved?: GitAuthView;
  form?: GitForm;
  busy: boolean;
  savedNotice: boolean;
  loadError?: string;
  saveError?: string;
  onChange: (form: GitForm) => void;
  onSave: () => void;
  onRetry: () => void;
}

export function GitRemoteScreen({
  saved,
  form,
  busy,
  savedNotice,
  loadError,
  saveError,
  onChange,
  onSave,
  onRetry,
}: GitRemoteScreenProps) {
  if (saved === undefined || form === undefined) {
    return (
      <SectionPage lede={t('native.git.lede', 'How git reaches your remote for this repository.')}>
        <Group label={t('native.git.connection', 'Connection')}>
          {loadError ? (
            <StateRow
              title={t('native.git.readFailed', "Po couldn't read this workspace's git settings just now")}
              description={t('native.git.readFailed.detail', '{error} Nothing has changed.', { error: loadError })}
              onRetry={onRetry}
            />
          ) : (
            <StateRow
              title={t('native.git.reading', 'Reading git settings')}
              description={t('native.common.takesAMoment', 'This takes a moment.')}
            />
          )}
        </Group>
      </SectionPage>
    );
  }
  const set = (patch: Partial<GitForm>) => onChange({ ...form, ...patch });
  const choices = methods();
  return (
    <SectionPage lede={t('native.git.lede', 'How git reaches your remote for this repository.')}>
      <Group label={t('native.git.connection', 'Connection')}>
        {choices.map((method, index) => (
          <CardOption
            key={method.value}
            title={method.title}
            detail={method.detail}
            selected={form.method === method.value}
            disabled={busy}
            onPress={() => set({ method: method.value })}
            last={index === choices.length - 1}
          />
        ))}
      </Group>
      {form.method === 'https' ? (
        <Group label={t('native.git.method.https', 'HTTPS token')}>
          <FieldRow
            title={t('native.git.host', 'Host')}
            value={form.host}
            onChangeText={(host) => set({ host })}
            mono
            detail={t('native.git.host.detail', 'The one host this token is sent to.')}
            disabled={busy}
          />
          <FieldRow
            title={t('native.git.username', 'Username')}
            value={form.username}
            onChangeText={(username) => set({ username })}
            disabled={busy}
          />
          <FieldRow
            title={t('native.git.token', 'Personal access token')}
            value={form.token}
            placeholder={
              saved.https?.hasToken
                ? t('native.git.token.keep', 'Leave blank to keep it')
                : t('native.git.token.paste', 'Paste a token')
            }
            onChangeText={(token) => set({ token })}
            secure
            badge={
              saved.https?.hasToken ? (
                <Badge tone="green">{t('native.git.token.saved', 'Token saved')}</Badge>
              ) : undefined
            }
            disabled={busy}
            last
          />
        </Group>
      ) : null}
      {form.method === 'ssh' ? (
        <Group label={t('native.git.method.ssh', 'SSH key')}>
          <FieldRow
            title={t('native.git.keyFile', 'Key file')}
            value={form.keyPath}
            placeholder={t('native.git.keyFile.placeholder', 'Leave blank to use your ssh-agent')}
            onChangeText={(keyPath) => set({ keyPath })}
            mono
            disabled={busy}
            last
          />
        </Group>
      ) : null}
      <ErrorLine>{saveError}</ErrorLine>
      <Button
        variant="primary"
        size="md"
        loading={busy}
        loadingLabel={t('native.common.saving', 'Saving')}
        onPress={onSave}
      >
        {t('native.git.save', 'Save')}
      </Button>
      <Note>
        {savedNotice
          ? t('native.git.savedNote', 'Saved. The token is saved on your computer, never on this phone.')
          : t('native.git.note', 'The token is saved on your computer, never on this phone.')}
      </Note>
    </SectionPage>
  );
}

export function useGitRemote(workspaceId: string, hostId?: string): GitRemoteScreenProps {
  const [saved, setSaved] = useState<GitAuthView>();
  const [form, setForm] = useState<GitForm>();
  const [busy, setBusy] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const load = useCallback(() => {
    setLoadError(undefined);
    void readGitAuth(workspaceId, hostId).then((read) => {
      if ('auth' in read) {
        setSaved(read.auth);
        setForm(formOf(read.auth));
      } else setLoadError(read.error);
    });
  }, [workspaceId, hostId]);
  useEffect(load, [load]);
  return {
    ...(saved ? { saved } : {}),
    ...(form ? { form } : {}),
    busy,
    savedNotice,
    ...(loadError ? { loadError } : {}),
    ...(saveError ? { saveError } : {}),
    onChange: (next) => {
      setForm(next);
      setSavedNotice(false);
    },
    onRetry: load,
    onSave: () => {
      if (!form) return;
      setBusy(true);
      setSaveError(undefined);
      setSavedNotice(false);
      void saveGitAuth(workspaceId, saveRequestOf(form), hostId).then((written) => {
        setBusy(false);
        if ('auth' in written) {
          setSaved(written.auth);
          setForm(formOf(written.auth));
          setSavedNotice(true);
        } else setSaveError(written.error);
      });
    },
  };
}
