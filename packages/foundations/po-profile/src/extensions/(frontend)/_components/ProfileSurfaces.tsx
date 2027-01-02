import {
  createApiClient,
  readProfileOrganization,
  sessionApiAddress,
  useLocale,
  useT,
  type SettingsPanelProps,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  EmptyState,
  LoadingState,
  Panel,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useMemo, useState } from 'react';

import { routes } from '../../../types/apiRoutes';
import { socialProfile } from '../_lib/profileSocial';
import { useManagementCatalog } from '../_lib/useManagementCatalog';
import { useProfileSocial } from '../_lib/useProfileSocial';
import { CloudProfiles } from './CloudProfiles';
import { ProfileOrganization } from './ProfileOrganization';
import { ProfilePlaybook } from './ProfilePlaybook';
import { ProfileScripts } from './ProfileScripts';
import {
  AboutPanel,
  AvatarStrip,
  CheckInsPanel,
  DeleteProfileDialog,
  EditProfileCard,
  MemoryPanel,
  NewProfileCard,
  ProfileHero,
  ProfileTileRows,
  SocialProfileLayout,
} from './ProfileSocial';
import { parseSocialTab, type SocialTab } from './profileSocialTypes';

function useApis(request: SettingsPanelProps['request'] | undefined, workspaceId?: string, key?: string) {
  return useMemo(() => {
    if (!request || key === undefined) return { api: undefined, hostApi: undefined };
    const client = createApiClient(routes, {
      scopes: ['host', 'workspace'],
      basePath: 'profile',
      transport: request,
      sessionAddress: sessionApiAddress,
    });
    return { api: workspaceId === undefined ? client.host : client.workspace(workspaceId), hostApi: client.host };
  }, [request, workspaceId, key]);
}

function Notice({ children, onRetry, action }: { children: ReactNode; onRetry?: () => void; action?: ReactNode }) {
  const t = useT();
  return (
    <Panel className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-po-dim">
      <p role="status">{children}</p>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t('profile.ui.tryAgain', 'Try again')}
        </Button>
      ) : null}
      {action}
    </Panel>
  );
}

export function ProfilePage({
  dashboardApi,
  pageItemId,
  pageTab,
  startChat,
  createAssistant,
  openSession,
  openWorkspace,
  openActionTarget,
  openOrgChart,
  renderOrganizationChart,
  organizationAvatarUrls,
  profileWorkspaces,
  openPersonalProfiles,
}: WebPluginSlotProps) {
  const { api, hostApi } = useApis(dashboardApi?.request, dashboardApi?.workspaceId, dashboardApi?.key);
  const { catalog, unavailable, refresh } = useManagementCatalog(api);
  const t = useT();
  if (!catalog)
    return unavailable ? (
      <EmptyState
        tone="error"
        title={t('profile.ui.couldNotLoadProfiles', 'Could not load profiles.')}
        action={{ label: t('profile.ui.tryAgain', 'Try again'), onAction: refresh }}
      />
    ) : (
      <LoadingState size="page" label={t('profile.ui.loadingProfiles', 'Loading profiles…')} />
    );
  if (catalog.capabilities?.memory === false && hostApi)
    return <CloudProfiles key={dashboardApi?.key} api={hostApi} orgEditable={catalog.capabilities.orgEditable} />;
  return (
    <SocialPage
      key={JSON.stringify([dashboardApi?.key, dashboardApi?.workspaceId, pageItemId, pageTab])}
      api={api}
      hostApi={hostApi}
      readOnly={dashboardApi?.workspaceId !== undefined}
      initialProfile={pageItemId}
      initialTab={parseSocialTab(pageTab)}
      organizationRequest={dashboardApi?.request}
      organizationWorkspaceId={dashboardApi?.workspaceId}
      startChat={startChat}
      createAssistant={createAssistant}
      openSession={openSession}
      openWorkspace={openWorkspace}
      openActionTarget={openActionTarget}
      openOrgChart={openOrgChart}
      renderOrganizationChart={renderOrganizationChart}
      organizationAvatarUrls={organizationAvatarUrls}
      profileWorkspaces={profileWorkspaces}
      openPersonalProfiles={openPersonalProfiles}
    />
  );
}

type SocialModal = { kind: 'edit' | 'delete'; name: string } | { kind: 'new' } | null;

function SocialPage({
  initialTab = 'about',
  createAssistant,
  openSession,
  openWorkspace,
  openActionTarget,
  openOrgChart,
  renderOrganizationChart,
  organizationAvatarUrls,
  profileWorkspaces,
  openPersonalProfiles,
  ...options
}: Omit<
  Parameters<typeof useProfileSocial>[0],
  'locale' | 't' | 'scriptsOpen' | 'organizationOpen' | 'readOrganization'
> & {
  initialTab?: SocialTab;
  createAssistant?: (profile: string) => void;
  openSession?: (sessionId: string) => void;
  openWorkspace?: (workspaceId: string) => void;
  openActionTarget?: WebPluginSlotProps['openActionTarget'];
} & Pick<
    WebPluginSlotProps,
    'openOrgChart' | 'openPersonalProfiles' | 'renderOrganizationChart' | 'organizationAvatarUrls' | 'profileWorkspaces'
  >) {
  const locale = useLocale();
  const t = useT();
  const [tab, setTab] = useState<SocialTab>(initialTab);
  const state = useProfileSocial({
    ...options,
    locale,
    t,
    scriptsOpen: tab === 'scripts',
    organizationOpen: tab === 'organization',
    readOrganization: readProfileOrganization,
  });
  const [modal, setModal] = useState<SocialModal>(null);
  const [playbook, setPlaybook] = useState<string>();
  const { selected, profiles } = state;

  useEffect(() => {
    setPlaybook(undefined);
    setModal((current) => (current && current.kind !== 'new' && current.name !== state.name ? null : current));
  }, [state.name]);

  const workspaceReadOnlyReason = t(
    'profile.ui.workspaceReadOnly',
    'Profile settings are read-only in a workspace. Change them from Profiles on this host. Memory still works here.',
  );
  const missingFallbackName =
    selected?.displayName ?? profiles?.find((entry) => entry.name === state.name)?.displayName ?? state.name;
  const notices = (
    <>
      {options.readOnly ? (
        <Notice
          action={
            openPersonalProfiles ? (
              <Button variant="outline" size="sm" onClick={openPersonalProfiles}>
                {t('profile.ui.personalProfiles', 'Personal profiles')}
              </Button>
            ) : undefined
          }
        >
          {workspaceReadOnlyReason}
        </Notice>
      ) : null}
      {state.unavailable ? (
        <Notice onRetry={state.retryCatalog}>
          {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
        </Notice>
      ) : null}
      {state.missing && missingFallbackName ? (
        <Notice>
          {t('profile.ui.profileMissing', 'That profile is no longer available. Showing {name}.', {
            name: missingFallbackName,
          })}
        </Notice>
      ) : null}
    </>
  );

  const checkInReadOnlyReason = state.canEditCheckIns
    ? undefined
    : options.readOnly
      ? workspaceReadOnlyReason
      : (selected?.readOnlyReason ?? t('profile.ui.fieldLocked', "This part of the profile can't be edited here."));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SocialProfileLayout
        notices={notices}
        switcher={
          profiles && profiles.length > 0 ? (
            <AvatarStrip
              profiles={profiles}
              workspaces={profileWorkspaces}
              selectedName={state.name}
              defaultName={state.defaultName}
              onSelect={state.select}
              onNew={state.canCreate ? () => setModal({ kind: 'new' }) : undefined}
            />
          ) : undefined
        }
      >
        {profiles === undefined ? (
          <LoadingState size="page" label={t('profile.ui.loadingProfiles', 'Loading profiles…')} />
        ) : profiles.length === 0 ? (
          state.unavailable ? null : (
            <EmptyState
              size="page"
              title={t('profile.ui.noProfilesYet', 'No profiles yet')}
              description={
                state.canCreate
                  ? t(
                      'profile.ui.createYourFirstAgentProfileToGivePoA',
                      'Create your first agent profile to give Po a consistent style, routine, and memory.',
                    )
                  : t('profile.ui.profilesAppearHere', 'Profiles created on this host appear here.')
              }
              action={
                state.canCreate
                  ? { label: t('profile.ui.newProfile', 'New profile'), onAction: () => setModal({ kind: 'new' }) }
                  : undefined
              }
            />
          )
        ) : selected ? (
          <ProfileHero
            profile={selected}
            isDefault={state.isDefault}
            tab={tab}
            onTabChange={setTab}
            showScripts
            showOrganization
            onMessage={state.message ? () => void state.message?.() : undefined}
            messagePending={state.messagePending}
            onEdit={state.editable && state.name ? () => setModal({ kind: 'edit', name: state.name! }) : undefined}
            onToggleDefault={state.canToggleDefault ? () => void state.toggleDefault() : undefined}
            onDelete={state.canDelete && state.name ? () => setModal({ kind: 'delete', name: state.name! }) : undefined}
          >
            {state.messageError ? <p className="px-1 text-sm text-po-red">{state.messageError}</p> : null}
            <TabsContent value="about">
              <AboutPanel
                key={selected.name}
                profile={selected}
                onOpenPlaybook={state.playbooks ? setPlaybook : undefined}
                onEdit={state.editable && state.name ? () => setModal({ kind: 'edit', name: state.name! }) : undefined}
              />
            </TabsContent>
            <TabsContent value="checkins">
              <CheckInsPanel
                key={`${selected.name}:${selected.checkIn ?? ''}:${selected.checkInPrompt ?? ''}`}
                profile={checkInReadOnlyReason ? { ...selected, readOnlyReason: checkInReadOnlyReason } : selected}
                onSave={state.saveCheckIns}
                onOpenChat={
                  openSession && selected.activeSessionId ? () => openSession(selected.activeSessionId!) : undefined
                }
              />
            </TabsContent>
            <TabsContent value="memory">
              <MemoryPanel
                key={selected.name}
                profile={selected}
                items={state.memories}
                error={state.memoryError}
                loading={state.memoryLoading}
                onRetry={state.retryMemory}
                onRemember={state.remember}
                onForget={state.forget}
              />
            </TabsContent>
            <TabsContent value="scripts">
              <ProfileScripts {...state.scripts} />
            </TabsContent>
            <TabsContent value="organization">
              <ProfileOrganization
                displayName={selected.displayName}
                workspaceScoped={options.readOnly}
                state={state.organization.status}
                data={state.organization.data}
                onRetry={state.organization.refresh}
                onOpenSession={openSession}
                onOpenWorkspace={openWorkspace}
                onCreateAssistant={createAssistant ? () => createAssistant(selected.name) : undefined}
                avatarUrl={selected.icon}
                openActionTarget={openActionTarget}
                onOpenOrgChart={openOrgChart}
                renderOrganizationChart={renderOrganizationChart}
                organizationAvatarUrls={organizationAvatarUrls}
              />
            </TabsContent>
          </ProfileHero>
        ) : state.pending ? (
          <Notice onRetry={state.retryCatalog}>
            {t('profile.ui.profileUnavailable', '{name} is not available right now.', { name: state.pending })}
          </Notice>
        ) : state.detailState === 'failed' ? (
          <Notice onRetry={state.retryDetail}>
            {t('profile.ui.couldNotLoadThisProfile', 'Could not load this profile.')}
          </Notice>
        ) : (
          <LoadingState size="panel" label={t('profile.ui.loadingProfile', 'Loading profile…')} />
        )}

        {playbook && state.playbooks ? (
          <ProfilePlaybook
            key={`${state.name}:${playbook}`}
            reference={playbook}
            onRead={state.playbooks.read}
            onSave={state.playbooks.save}
            onClose={() => setPlaybook(undefined)}
          />
        ) : null}

        {selected ? (
          <Dialog
            open={Boolean(modal?.kind === 'edit' && modal.name === state.name)}
            onOpenChange={(open) => setModal(open && state.name ? { kind: 'edit', name: state.name } : null)}
          >
            <DialogContent width="lg" className="p-0">
              <EditProfileCard
                key={`${selected.name}:${state.conflict}`}
                profile={selected}
                showConflict={state.conflict}
                onReload={state.reload}
                onCancel={() => setModal(null)}
                onSave={async (values) => {
                  const failure = await state.saveEdit(values);
                  if (!failure) setModal(null);
                  return failure;
                }}
              />
            </DialogContent>
          </Dialog>
        ) : null}

        <Dialog open={modal?.kind === 'new'} onOpenChange={(open) => setModal(open ? { kind: 'new' } : null)}>
          <DialogContent width="md" className="p-0">
            <NewProfileCard
              onCancel={() => setModal(null)}
              onCreate={async (values) => {
                const failure = await state.create(values);
                if (!failure) {
                  setModal(null);
                  setTab('about');
                }
                return failure;
              }}
            />
          </DialogContent>
        </Dialog>

        {selected ? (
          <DeleteProfileDialog
            profile={selected}
            open={Boolean(modal?.kind === 'delete' && modal.name === state.name)}
            onOpenChange={(open) => setModal(open && state.name ? { kind: 'delete', name: state.name } : null)}
            onConfirm={async () => {
              const failure = await state.remove();
              if (!failure) setModal(null);
              return failure;
            }}
          />
        ) : null}
      </SocialProfileLayout>
    </div>
  );
}

export function ProfileDashboardTile({ dashboardApi, openPage, homeProfiles }: WebPluginSlotProps) {
  const locale = useLocale();
  const t = useT();
  const { api } = useApis(dashboardApi?.request, dashboardApi?.workspaceId, dashboardApi?.key);
  const { catalog, unavailable } = useManagementCatalog(api);
  const profiles = [
    ...(homeProfiles ?? []),
    ...(catalog?.profiles.slice(0, 3).map((profile) => socialProfile(t, profile, undefined, undefined, locale)) ?? []),
  ].slice(0, 3);
  return (
    <ProfileTileRows
      profiles={profiles.length || catalog || unavailable ? profiles : undefined}
      defaultName={catalog?.default?.name}
      unavailable={unavailable && !profiles.length}
      onOpen={openPage ? (name) => openPage('profiles', name) : undefined}
      // The first row's workspace lists its assistants; the host page alone lists only personal profiles.
      onOpenAll={homeProfiles?.[0]?.open ?? (openPage ? () => openPage('profiles') : undefined)}
    />
  );
}
