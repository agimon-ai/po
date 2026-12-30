import { t } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { SettingsTitle, SettingsDescription } from '@agimon-ai/po-web-components';
import { useState, type CSSProperties, type ReactNode } from 'react';

import type { VaultDialog, VaultSettingsViewProps } from '../../../../types/vaultSettings';
import { VaultSettingsView } from './VaultSettingsView';

function Frame({ children }: { children: ReactNode }) {
  return (
    <>
      {([false, true] as const).map((dark) => (
        <div
          key={String(dark)}
          style={
            {
              ...themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!),
              colorScheme: dark ? 'dark' : 'light',
            } as CSSProperties
          }
          data-dark={dark}
          className="hidden min-h-screen w-screen bg-po-bg p-4 text-po-text data-[dark=true]:block sm:p-6 sm:data-[dark=false]:block sm:data-[dark=true]:hidden"
        >
          <div className="mx-auto max-w-3xl">{children}</div>
        </div>
      ))}
    </>
  );
}

/** Production View with deterministic, value-free metadata. No API or secret is read by this story. */
function Runtime({
  scope = 'member',
  admin = true,
  state = 'ready',
}: {
  scope?: 'org' | 'member';
  admin?: boolean;
  state?: 'ready' | 'empty' | 'loading' | 'failed';
}) {
  const [owner, setOwner] = useState(scope);
  const [dialog, setDialog] = useState<VaultDialog>();
  const [draft, setDraft] = useState({ namespace: '', key: '', value: '' });
  const props: VaultSettingsViewProps = {
    protection: 'account',
    account: owner === 'org',
    cloud: { owner, canManage: owner === 'member' || admin },
    ...(state === 'loading'
      ? {}
      : {
          entries:
            state === 'empty'
              ? []
              : [
                  {
                    namespace: owner === 'org' ? 'registry' : 'research',
                    key: owner === 'org' ? 'Release registry' : 'My research account',
                    shared: owner === 'org',
                    revision: 1,
                    updatedAt: 1730000000000,
                  },
                ],
        }),
    ...(state === 'failed' ? { error: 'unavailable' } : {}),
    query: '',
    draft,
    shareNew: false,
    dialog,
    onOwnerChange: (next) => {
      setOwner(next);
      setDialog(undefined);
    },
    onQueryChange: () => undefined,
    onAdd: () => setDialog({ kind: 'add' }),
    onReplace: (entry) => setDialog({ kind: 'replace', entry }),
    onRemove: (entry) => setDialog({ kind: 'remove', entry }),
    onMove: () => undefined,
    onDraftChange: (field, value) => setDraft((current) => ({ ...current, [field]: value })),
    onShareNewChange: () => undefined,
    onSubmit: () => setDialog(undefined),
    onCancel: () => setDialog(undefined),
    onRetry: () => undefined,
  };
  return (
    <Frame>
      <VaultSettingsView {...props}>
        <SettingsTitle>{t('vault.cloud.title', 'Vault')}</SettingsTitle>
        <SettingsDescription>
          {t('vault.cloud.description', 'Secrets Po can use. Only names and descriptions appear here, never values.')}
        </SettingsDescription>
      </VaultSettingsView>
    </Frame>
  );
}

export default { title: 'Vault/Cloud settings runtime', component: Runtime, tags: ['style-system', 'web'] };
export const Personal = { render: () => <Runtime /> };
export const OrgAdmin = { render: () => <Runtime scope="org" /> };
export const OrgMember = { render: () => <Runtime scope="org" admin={false} /> };
export const Empty = { render: () => <Runtime state="empty" /> };
export const Loading = { render: () => <Runtime state="loading" /> };
export const LoadFailed = { render: () => <Runtime state="failed" /> };
