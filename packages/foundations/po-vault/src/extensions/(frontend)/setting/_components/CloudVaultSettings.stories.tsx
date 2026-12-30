import { t } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  EmptyState,
  LoadingState,
  LockIcon,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

type State = 'ready' | 'empty' | 'loading' | 'failed';

// Both theme fixtures are pure presentation. Only the viewport-matched fixture is visible.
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

function Secrets({ org, admin, state }: { org: boolean; admin: boolean; state: State }) {
  const manageable = !org || admin;
  if (state === 'failed')
    return (
      <EmptyState
        tone="error"
        title={t('vault.cloud.loadFailed', "Couldn't load secrets")}
        description={t('vault.cloud.retryHelp', 'Your secrets have not changed. Try loading them again.')}
        action={{ label: t('vault.cloud.tryAgain', 'Try again'), onAction: () => undefined }}
      />
    );
  if (state === 'loading') return <LoadingState label={t('vault.cloud.loading', 'Loading secrets')} />;
  if (state === 'empty')
    return (
      <EmptyState
        icon={<LockIcon />}
        title={t('vault.cloud.empty', 'No secrets yet')}
        description={
          manageable
            ? t('vault.cloud.emptyManage', 'Add a secret for Po to use through an allowed credential reference.')
            : t('vault.cloud.emptyMember', 'An org admin can add secrets for members to use.')
        }
        action={manageable ? { label: t('vault.cloud.add', 'Add secret'), onAction: () => undefined } : undefined}
      />
    );
  return (
    <div className="flex flex-col gap-4">
      {manageable ? (
        <div>
          <Button variant="primary">{t('vault.cloud.add', 'Add secret')}</Button>
        </div>
      ) : null}
      <SettingsCard>
        <SettingsRow>
          <LockIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
          <SettingsRowText>
            <SettingsRowTitle>
              {org
                ? t('vault.cloud.orgName', 'Release registry')
                : t('vault.cloud.personalName', 'My research account')}
            </SettingsRowTitle>
            <SettingsRowDescription>
              {org
                ? t('vault.cloud.orgDescription', 'Publish approved packages to the org registry.')
                : t('vault.cloud.personalDescription', 'Read research saved in my own account.')}
            </SettingsRowDescription>
          </SettingsRowText>
          {manageable ? <Button variant="outline">{t('vault.cloud.manage', 'Manage')}</Button> : null}
        </SettingsRow>
      </SettingsCard>
    </div>
  );
}

function Target({
  scope = 'personal',
  admin = true,
  state = 'ready',
}: {
  scope?: 'personal' | 'org';
  admin?: boolean;
  state?: State;
}) {
  return (
    <Frame>
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>{t('vault.cloud.title', 'Vault')}</SettingsTitle>
          <SettingsDescription>
            {t('vault.cloud.description', 'Secrets Po can use. Only names and descriptions appear here, never values.')}
          </SettingsDescription>
          <SettingsNote>{t('vault.cloud.mockup', 'Design preview. Actions do not change secrets.')}</SettingsNote>
        </SettingsHeader>
        <Tabs defaultValue={scope} className="flex flex-col gap-5">
          <TabsList aria-label={t('vault.cloud.scope', 'Secret scope')}>
            <TabsTrigger value="personal">{t('vault.cloud.personal', 'Personal')}</TabsTrigger>
            <TabsTrigger value="org">{t('vault.cloud.org', 'Org')}</TabsTrigger>
          </TabsList>
          <TabsContent value="personal" className="space-y-4">
            <SettingsNote>
              {t(
                'vault.cloud.personalHelp',
                'Only your secrets in this org. Other members, including admins, cannot see them.',
              )}
            </SettingsNote>
            <Secrets org={false} admin={admin} state={state} />
          </TabsContent>
          <TabsContent value="org" className="space-y-4">
            <SettingsNote>
              {admin
                ? t('vault.cloud.adminHelp', 'Shared with this org. As an admin, you can manage these secrets.')
                : t(
                    'vault.cloud.memberHelp',
                    'Shared with this org. You can use allowed secrets. Only admins can manage them.',
                  )}
            </SettingsNote>
            <Secrets org admin={admin} state={state} />
          </TabsContent>
        </Tabs>
      </SettingsPage>
    </Frame>
  );
}

export default { title: 'Vault/Cloud settings', component: Target, tags: ['style-system', 'mockup', 'web'] };
export const Playground = { render: () => <Target /> };
export const OrgAdmin = { render: () => <Target scope="org" /> };
export const OrgMember = { render: () => <Target scope="org" admin={false} /> };
export const Empty = { render: () => <Target state="empty" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const LoadFailed = { render: () => <Target state="failed" /> };
