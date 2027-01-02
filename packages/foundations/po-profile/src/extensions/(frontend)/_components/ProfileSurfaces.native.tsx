import {
  createApiClient,
  readProfileOrganization,
  sessionApiAddress,
  useLocale,
  useT,
  type SettingsPanelProps,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  Panel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-native-components';
import { useMemo, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { routes } from '../../../types/apiRoutes';
import type {} from '../../../types/unistyles.native';
import { useProfileSocial } from '../_lib/useProfileSocial';
import { ProfileOrganization } from './ProfileOrganization.native';
import { ProfileScripts } from './ProfileScripts.native';
import {
  AboutPanel,
  AvatarStrip,
  CheckInsPanel,
  DeleteProfileDialog,
  EditProfileForm,
  MemoryPanel,
  NewProfileForm,
  ProfileHero,
  ProfileTopBar,
} from './ProfileSocial.native';
import { combinedProfileList, type NativeProfileSlotProps } from './ProfileTiles.native';
export { ProfileDashboardTile, ProfileHomeTile } from './ProfileTiles.native';
import {
  editProfileValues,
  parseSocialTab,
  type EditProfileValues,
  type NewProfileValues,
  type SocialTab,
} from './profileSocialTypes';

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

const EMPTY_NEW_PROFILE: NewProfileValues = { displayName: '', alias: 'new-agent', preset: 'focused', routine: '' };

export function ProfilePage(props: NativeProfileSlotProps) {
  return combinedProfileList(props) ?? <HostProfilePage {...props} />;
}

function HostProfilePage({
  dashboardApi,
  pageItemId,
  pageTab,
  startChat,
  createAssistant,
  openSession,
  openWorkspace,
  openActionTarget,
  openOrgChart,
}: WebPluginSlotProps) {
  const { api, hostApi } = useApis(dashboardApi?.request, dashboardApi?.workspaceId, dashboardApi?.key);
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
    />
  );
}

function SocialPage({
  initialTab = 'about',
  createAssistant,
  openSession,
  openWorkspace,
  openActionTarget,
  openOrgChart,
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
  openOrgChart?: WebPluginSlotProps['openOrgChart'];
}) {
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
  const [modal, setModal] = useState<'edit' | 'new' | 'delete' | null>(null);
  const [edit, setEdit] = useState<EditProfileValues>();
  const [created, setCreated] = useState<NewProfileValues>(EMPTY_NEW_PROFILE);
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string>();
  const { selected, profiles } = state;
  const openEdit = () => {
    if (!selected) return;
    setEdit(editProfileValues(selected));
    setSheetError(undefined);
    setModal('edit');
  };
  const openNew = () => {
    setCreated(EMPTY_NEW_PROFILE);
    setSheetError(undefined);
    setModal('new');
  };
  const submit = async (run: () => Promise<string | undefined>) => {
    setBusy(true);
    const failure = await run();
    setBusy(false);
    setSheetError(failure);
    if (!failure) setModal(null);
  };

  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.pageContent} keyboardShouldPersistTaps="handled">
      <ProfileTopBar
        isDefault={state.isDefault}
        onToggleDefault={selected && state.canToggleDefault ? () => void state.toggleDefault() : undefined}
        onDelete={selected && state.canDelete ? () => setModal('delete') : undefined}
      />
      {state.unavailable ? (
        <Panel style={styles.notice}>
          <Text style={styles.dim}>
            {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
          </Text>
          <Button variant="outline" size="sm" onPress={state.retry}>
            {t('profile.ui.tryAgain', 'Try again')}
          </Button>
        </Panel>
      ) : null}
      {profiles === undefined ? (
        <Text style={styles.dim}>{t('profile.ui.loadingProfiles', 'Loading profiles…')}</Text>
      ) : profiles.length === 0 ? (
        state.unavailable ? null : (
          <Panel style={styles.notice}>
            <EmptyState
              title={t('profile.ui.noProfilesYet', 'No profiles yet')}
              description={t(
                'profile.ui.createYourFirstAgentProfileToGivePoA',
                'Create your first agent profile to give Po a consistent style, routine, and memory.',
              )}
            />
            {state.canCreate ? (
              <Button variant="primary" size="md" onPress={openNew}>
                {t('profile.ui.newProfile', 'New profile')}
              </Button>
            ) : null}
          </Panel>
        )
      ) : (
        <>
          <AvatarStrip
            profiles={profiles}
            selectedName={selected?.name}
            onSelect={(name) => {
              state.select(name);
            }}
            onNew={state.canCreate ? openNew : undefined}
          />
          {selected ? (
            <>
              <ProfileHero
                profile={selected}
                isDefault={state.isDefault}
                onMessage={state.message ? () => void state.message?.() : undefined}
                messagePending={state.messagePending}
                onEdit={state.editable ? openEdit : undefined}
              />
              {state.messageError ? <Text style={styles.error}>{state.messageError}</Text> : null}
              <Tabs value={tab} onValueChange={(value) => setTab(value as SocialTab)}>
                <TabsList style={styles.tabsList}>
                  <TabsTrigger value="about">{t('profile.ui.about', 'About')}</TabsTrigger>
                  <TabsTrigger value="checkins">{t('profile.ui.checkIns', 'Check-ins')}</TabsTrigger>
                  <TabsTrigger value="memory">{t('profile.ui.memory', 'Memory')}</TabsTrigger>
                  <TabsTrigger value="scripts">{t('profile.scripts.tab', 'Scripts')}</TabsTrigger>
                  <TabsTrigger value="organization">{t('profile.org.tab', 'Organization')}</TabsTrigger>
                </TabsList>
                <TabsContent value="about">
                  <AboutPanel key={selected.name} profile={selected} />
                </TabsContent>
                <TabsContent value="checkins">
                  <CheckInsPanel
                    key={`${selected.name}:${selected.checkIn ?? ''}:${selected.checkInPrompt ?? ''}`}
                    profile={selected}
                    readOnly={!state.canEditCheckIns}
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
                  />
                </TabsContent>
              </Tabs>
            </>
          ) : state.detailState === 'failed' ? (
            <Panel style={styles.notice}>
              <Text style={styles.dim}>{t('profile.ui.couldNotLoadThisProfile', 'Could not load this profile.')}</Text>
              <Button variant="outline" size="sm" onPress={state.retry}>
                {t('profile.ui.tryAgain', 'Try again')}
              </Button>
            </Panel>
          ) : (
            <Text style={styles.dim}>{t('profile.ui.loadingProfile', 'Loading profile…')}</Text>
          )}
        </>
      )}

      <Sheet open={modal === 'edit' || modal === 'new'} onOpenChange={(open) => (open ? undefined : setModal(null))}>
        <SheetContent
          footer={
            <View style={styles.sheetFooter}>
              <View style={styles.flexOne}>
                <Button variant="outline" size="lg" onPress={() => setModal(null)}>
                  {t('profile.ui.cancel', 'Cancel')}
                </Button>
              </View>
              <View style={styles.flexOne}>
                <Button
                  variant="primary"
                  size="lg"
                  loading={busy}
                  loadingLabel={
                    modal === 'new'
                      ? t('profile.ui.creatingProfile', 'Creating profile')
                      : t('profile.ui.savingProfile', 'Saving profile')
                  }
                  disabled={modal === 'new' ? !created.displayName.trim() : state.conflict || !edit?.displayName.trim()}
                  onPress={() =>
                    void submit(() =>
                      modal === 'new'
                        ? state.create(created)
                        : edit
                          ? state.saveEdit(edit)
                          : Promise.resolve(undefined),
                    )
                  }
                >
                  {modal === 'new' ? t('profile.ui.create', 'Create') : t('profile.ui.saveChanges', 'Save changes')}
                </Button>
              </View>
            </View>
          }
        >
          <SheetHeader>
            <SheetTitle>
              {modal === 'new'
                ? t('profile.ui.newProfile', 'New profile')
                : t('profile.ui.editProfile', 'Edit profile')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            {modal === 'new' ? (
              <NewProfileForm values={created} onChange={setCreated} error={sheetError} />
            ) : selected && edit ? (
              <EditProfileForm
                profile={selected}
                values={edit}
                onChange={setEdit}
                showConflict={state.conflict}
                onReload={() => {
                  state.reload();
                  setModal(null);
                }}
                error={sheetError}
              />
            ) : null}
          </SheetBody>
        </SheetContent>
      </Sheet>

      {selected ? (
        <DeleteProfileDialog
          profile={selected}
          open={modal === 'delete'}
          onOpenChange={(open) => setModal(open ? 'delete' : null)}
          onConfirm={async () => {
            const failure = await state.remove();
            if (!failure) setModal(null);
            return failure;
          }}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { flex: 1 },
  pageContent: {
    gap: theme.spacing(3.5),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(4),
    paddingBottom: theme.spacing(12),
  },
  flexOne: { flex: 1, minWidth: 0 },
  notice: { gap: theme.spacing(3), padding: theme.spacing(4) },
  tabsList: { paddingVertical: theme.spacing(0.5) },
  sheetFooter: {
    flexDirection: 'row',
    gap: theme.spacing(2.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  dim: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
  error: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.red },
}));
