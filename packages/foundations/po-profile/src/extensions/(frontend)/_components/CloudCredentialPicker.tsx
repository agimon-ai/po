import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Label,
  LoadingState,
  LockIcon,
  SettingsCard,
  SettingsNote,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useEffect, useId, useState } from 'react';

import type {
  CloudCredentialOption,
  CloudCredentialReference,
  CloudCredentialsSnapshot,
} from '../../../types/cloudCredentials';
import type { ProfileManagementApi } from '../_lib/useManagementCatalog';

const optionId = (entry: CloudCredentialOption) => JSON.stringify([entry.owner, entry.namespace, entry.key]);

/** Connected metadata-only picker. Its independent save never submits the surrounding profile form. */
export function CloudCredentialPicker({
  api,
  scope,
  name,
  readOnly = false,
}: {
  api: ProfileManagementApi;
  scope: 'org' | 'member';
  name: string;
  readOnly?: boolean;
}) {
  const t = useT();
  const id = useId();
  const [snapshot, setSnapshot] = useState<CloudCredentialsSnapshot>();
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [selection, setSelection] = useState('');
  const [alias, setAlias] = useState('');
  const [purpose, setPurpose] = useState('');
  const [origins, setOrigins] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const abort = new AbortController();
    setSnapshot(undefined);
    setFailed(false);
    void api
      .profileCredentials({ query: { scope, name }, signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted) return;
        if (result.ok) setSnapshot(result.data);
        else setFailed(true);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [api, scope, name, reload]);
  const save = async (references: CloudCredentialReference[]) => {
    if (!snapshot || busy || readOnly) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.editProfileCredentials({
        query: { scope, name },
        body: { revision: snapshot.revision, references },
      });
      if (!result.ok) {
        setError(
          result.status === 409
            ? t('profile.credentials.conflict', 'A secret or reference changed. Reload before trying again.')
            : t(
                'profile.credentials.saveFailed',
                "Couldn't save credential references. Check the alias, purpose and exact allowed origins.",
              ),
        );
        return;
      }
      setSnapshot({ ...snapshot, references, revision: result.data.revision });
    } catch {
      setError(t('profile.credentials.saveUnreachable', "Couldn't save credential references. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const selected = snapshot?.entries.find((entry) => optionId(entry) === selection);
  return (
    <section
      className="flex flex-col gap-4"
      aria-label={t('profile.credentials.title', 'Credentials')}
      aria-busy={busy}
    >
      <h3 className="text-base font-medium text-po-hi">{t('profile.credentials.title', 'Credentials')}</h3>
      <SettingsNote>
        {scope === 'org'
          ? t(
              'profile.credentials.orgHelp',
              'Org profiles can only use org secrets, so private secrets are not listed.',
            )
          : t(
              'profile.credentials.privateHelp',
              'Private profiles can use your own secrets and secrets the org allows.',
            )}
      </SettingsNote>
      <SettingsNote>
        {t(
          'profile.credentials.referenceHelp',
          'Only the reference, purpose and allowed sites are saved. No secret value is copied.',
        )}
      </SettingsNote>
      {failed ? (
        <EmptyState
          tone="error"
          title={t('profile.credentials.loadFailed', "Couldn't load credential references")}
          action={{
            label: t('profile.credentials.retry', 'Try again'),
            onAction: () => setReload((value) => value + 1),
          }}
        />
      ) : !snapshot ? (
        <LoadingState label={t('profile.credentials.loading', 'Loading credential references')} />
      ) : (
        <>
          <h4 className="text-sm font-medium text-po-hi">{t('profile.credentials.selected', 'Selected references')}</h4>
          {snapshot.references.length === 0 ? (
            <SettingsNote>{t('profile.credentials.none', 'No credential references selected.')}</SettingsNote>
          ) : (
            snapshot.references.map((ref) => {
              const available = snapshot.entries.some(
                (entry) =>
                  optionId(entry) === optionId(ref) &&
                  entry.revision === ref.revision &&
                  entry.updatedAt === ref.updatedAt &&
                  entry.version === ref.version,
              );
              return (
                <SettingsCard key={ref.alias} className="space-y-2 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <LockIcon className="size-3" aria-hidden />
                    <span>
                      {ref.namespace} / {ref.key}
                    </span>
                    <Badge>
                      {ref.owner === 'org'
                        ? t('profile.credentials.org', 'Org')
                        : t('profile.credentials.personal', 'Private')}
                    </Badge>
                    {!available ? <Badge>{t('profile.credentials.missing', 'Missing or changed')}</Badge> : null}
                  </div>
                  <p className="text-sm text-po-dim">
                    {ref.alias}: {ref.purpose}
                  </p>
                  <p className="break-words text-sm text-po-dim">{ref.allowedOrigins.join(', ')}</p>
                  {!readOnly ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void save(snapshot.references.filter((entry) => entry.alias !== ref.alias))}
                    >
                      {t('profile.credentials.remove', 'Remove reference')}
                    </Button>
                  ) : null}
                </SettingsCard>
              );
            })
          )}
          {!readOnly ? (
            <>
              <h4 className="text-sm font-medium text-po-hi">
                {t('profile.credentials.available', 'Available secrets')}
              </h4>
              {snapshot.entries.length === 0 ? (
                <SettingsNote>
                  {t('profile.credentials.noSecrets', 'Add a secret in Vault first. Values never appear here.')}
                </SettingsNote>
              ) : (
                <Tabs
                  value={selection}
                  onValueChange={(value) => {
                    setSelection(value);
                    const entry = snapshot.entries.find((option) => optionId(option) === value);
                    setAlias(
                      entry?.key
                        .toUpperCase()
                        .replace(/[^A-Z0-9_]/g, '_')
                        .replace(/^[^A-Z]/, 'SECRET_')
                        .slice(0, 64) ?? '',
                    );
                  }}
                  className="flex flex-col gap-4"
                >
                  <TabsList
                    aria-label={t('profile.credentials.available', 'Available secrets')}
                    className="flex-col items-stretch gap-2"
                  >
                    {snapshot.entries.map((entry) => (
                      <TabsTrigger
                        key={optionId(entry)}
                        value={optionId(entry)}
                        disabled={busy}
                        className="w-full items-start justify-between gap-3 border border-po-border p-3 text-left"
                      >
                        <span className="min-w-0 break-words">
                          {entry.key}
                          <span className="block text-sm font-normal text-po-dim">{entry.namespace}</span>
                        </span>
                        <Badge>
                          {entry.owner === 'org'
                            ? t('profile.credentials.org', 'Org')
                            : t('profile.credentials.personal', 'Private')}
                        </Badge>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  {selected ? (
                    <TabsContent value={selection}>
                      <SettingsCard className="space-y-4 p-4">
                        <Label className="flex flex-col items-stretch gap-2" htmlFor={`${id}-alias`}>
                          {t('profile.credentials.alias', 'Alias')}
                          <Input
                            id={`${id}-alias`}
                            value={alias}
                            disabled={busy}
                            onChange={(event) => setAlias(event.target.value)}
                          />
                        </Label>
                        <Label className="flex flex-col items-stretch gap-2" htmlFor={`${id}-purpose`}>
                          {t('profile.credentials.purpose', 'Purpose')}
                          <Input
                            id={`${id}-purpose`}
                            value={purpose}
                            disabled={busy}
                            onChange={(event) => setPurpose(event.target.value)}
                          />
                        </Label>
                        <Label className="flex flex-col items-stretch gap-2" htmlFor={`${id}-sites`}>
                          {t('profile.credentials.sites', 'Allowed sites')}
                          <Input
                            id={`${id}-sites`}
                            value={origins}
                            disabled={busy}
                            onChange={(event) => setOrigins(event.target.value)}
                          />
                        </Label>
                        <p className="text-sm text-po-dim">
                          {t(
                            'profile.credentials.sitesHelp',
                            'Only these exact HTTP(S) origins may receive this credential. Separate origins with commas.',
                          )}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={
                            busy ||
                            !purpose.trim() ||
                            !origins.trim() ||
                            !/^[A-Z][A-Z0-9_]{0,63}$/.test(alias) ||
                            snapshot.references.some((ref) => ref.alias === alias)
                          }
                          onClick={() =>
                            void save([
                              ...snapshot.references,
                              {
                                ...selected,
                                alias,
                                purpose: purpose.trim(),
                                allowedOrigins: origins
                                  .split(',')
                                  .map((value) => value.trim())
                                  .filter(Boolean),
                              },
                            ])
                          }
                        >
                          {t('profile.credentials.add', 'Add reference')}
                        </Button>
                      </SettingsCard>
                    </TabsContent>
                  ) : null}
                </Tabs>
              )}
            </>
          ) : null}
          {error ? (
            <div role="alert" className="space-y-2">
              <p className="text-sm text-po-red">{error}</p>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setReload((value) => value + 1)}>
                {t('profile.credentials.reload', 'Reload references')}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
