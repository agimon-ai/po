import { nonPortableConfigYaml, t } from '@agimon-ai/po-core/native';
import { Select } from '@agimon-ai/po-native-components';
import { useFocusEffect } from '@react-navigation/native';
import { type ReactNode, useCallback, useRef, useState } from 'react';

import { createAccountClient, grantGlobalSettings, selectedIdentityIssuer } from '../services/accountClient';
import { CardBody, GlobalSettingsView, Group, Row } from './SettingsScreen';

/** Reads the member tier directly from the signed-in issuer, not the selected computer. `children` are rows about the person, such as My profile. */
export function GlobalSettings({
  children,
  account,
  onOpenAccount,
}: { children?: ReactNode; account?: string; onOpenAccount?: () => void } = {}) {
  const epoch = useRef(0);
  const [client, setClient] = useState<Awaited<ReturnType<typeof createAccountClient>>>();
  const [organizations, setOrganizations] = useState<{ id: string; name: string }[]>([]);
  const [org, setOrg] = useState('');
  const [document, setDocument] = useState<{ yaml: string; hash: string }>();
  const [yaml, setYaml] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [noticeTone, setNoticeTone] = useState<'saved' | 'deferred'>('saved');
  const [conflict, setConflict] = useState(false);
  const [reloads, setReloads] = useState(0);
  const chosenOrg = useRef(org);
  chosenOrg.current = org;
  useFocusEffect(
    useCallback(() => {
      let active = true;
      setClient(undefined);
      setBusy(false);
      setDocument(undefined);
      setOrganizations([]);
      setError(undefined);
      setNotice(undefined);
      void (async () => {
        const auth = await createAccountClient(await selectedIdentityIssuer());
        if (!(await auth.session())) return;
        const orgs = await auth.request<{ id: string; name: string }[]>('/organization/list');
        if (!Array.isArray(orgs) || orgs.some((item) => typeof item.id !== 'string' || typeof item.name !== 'string'))
          throw new Error(t('native.global.invalidNetworks', 'Invalid account networks.'));
        if (active) {
          setClient(auth);
          setOrganizations(orgs);
          // Coming back to Settings keeps the network chosen before, while it is still listed.
          const current = chosenOrg.current;
          setOrg(orgs.some((item) => item.id === current) ? current : (orgs[0]?.id ?? ''));
        }
      })().catch((error: unknown) => {
        if (active)
          setError(
            error instanceof Error ? error.message : t('native.global.loadFailed', 'Could not load Global settings.'),
          );
      });
      return () => {
        active = false;
      };
    }, []),
  );
  useFocusEffect(
    useCallback(() => {
      let active = true;
      const revision = ++epoch.current;
      setDocument(undefined);
      setError(undefined);
      setNotice(undefined);
      setConflict(false);
      if (client && org) {
        setBusy(true);
        void client
          .request<{ yaml: string; hash: string }>(`/api/account/settings?org=${encodeURIComponent(org)}`)
          .then((value) => {
            if (typeof value?.yaml !== 'string' || typeof value.hash !== 'string')
              throw new Error(t('native.global.invalid', 'Invalid Global settings.'));
            if (active) {
              setDocument(value);
              setYaml(value.yaml);
            }
          })
          .catch((error: unknown) => {
            if (active)
              setError(
                error instanceof Error
                  ? error.message
                  : t('native.global.readFailed', 'Could not read Global settings.'),
              );
          })
          .finally(() => {
            if (active) setBusy(false);
          });
      }
      return () => {
        active = false;
        if (epoch.current === revision) epoch.current++;
      };
    }, [client, org, reloads]),
  );
  const save = () => {
    if (!client || !document || busy) return;
    setError(undefined);
    setNotice(undefined);
    setConflict(false);
    try {
      const rejected = nonPortableConfigYaml(yaml);
      if (rejected.length)
        throw new Error(
          t('native.global.keepOnHost', 'Keep these settings on a host: {keys}', { keys: rejected.join(', ') }),
        );
    } catch (error) {
      setError(error instanceof Error ? error.message : t('native.global.invalidYaml', 'Invalid settings YAML.'));
      return;
    }
    const revision = epoch.current;
    setBusy(true);
    void client
      .put<{ hash: string }>(
        `/api/account/settings?org=${encodeURIComponent(org)}&expectedHash=${encodeURIComponent(document.hash)}`,
        yaml,
      )
      .then(async (result) => {
        if (typeof result?.hash !== 'string')
          throw new Error(t('native.global.notConfirmed', 'The identity home did not confirm saving.'));
        if (epoch.current === revision) setDocument({ yaml, hash: result.hash });
        try {
          await grantGlobalSettings(client.issuer, org);
          if (epoch.current === revision) {
            setNoticeTone('saved');
            setNotice(t('native.global.saved', 'Global settings saved.'));
          }
        } catch {
          if (epoch.current === revision) setNoticeTone('deferred');
          if (epoch.current === revision)
            setNotice(
              t(
                'native.global.savedPartial',
                'Global settings are saved. Permission could not reach every host yet. Work here can continue.',
              ),
            );
        }
      })
      .catch((error: unknown) => {
        if (epoch.current !== revision) return;
        // A 409 means another device saved first: keep the draft and offer Reload.
        if ((error as { status?: unknown } | null)?.status === 409) {
          setConflict(true);
          return;
        }
        setError(
          error instanceof Error ? error.message : t('native.global.saveFailed', 'Could not save Global settings.'),
        );
      })
      .finally(() => {
        if (epoch.current === revision) setBusy(false);
      });
  };
  return (
    <Group
      label={t('native.global.title', 'Global')}
      hint={
        client
          ? t('native.global.hint', 'Your portable preferences across hosts.')
          : t('native.global.hintSignedOut', 'Sign in to edit your portable preferences across hosts.')
      }
    >
      {children}
      {organizations.length ? (
        <CardBody>
          <Select
            title={t('native.global.network', 'Account network')}
            value={org}
            options={organizations.map((item) => ({ value: item.id, label: item.name }))}
            onValueChange={setOrg}
            disabled={busy}
          />
        </CardBody>
      ) : null}
      {document ? (
        <GlobalSettingsView
          yaml={yaml}
          onChange={setYaml}
          onSave={save}
          busy={busy}
          error={error}
          notice={notice}
          noticeTone={noticeTone}
          conflict={conflict}
          onReload={() => setReloads(reloads + 1)}
          {...(account ? { account } : {})}
          {...(onOpenAccount ? { onOpenAccount } : {})}
        />
      ) : (
        <Row
          title={
            busy
              ? t('native.global.loading', 'Loading Global settings')
              : t('native.global.unavailable', 'Global settings unavailable')
          }
          description={error ?? t('native.global.chooseNetwork', 'Choose an account network after signing in.')}
          last
        />
      )}
    </Group>
  );
}
