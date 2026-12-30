import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  cn,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  PuzzleIcon,
  LockIcon,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsTitle,
  Skeleton,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, type ReactNode, useRef } from 'react';

import { PluginMark } from './PluginMark';

export type OrgLibraryTab = 'org' | 'mine' | 'personal';
export type OrgLibraryReview =
  | 'upload'
  | 'zip'
  | 'tgz'
  | 'enable'
  | 'update'
  | 'remove'
  | 'remove-library'
  | 'restore'
  | null;
export interface OrgLibraryItem {
  id: string;
  name: string;
  version: string;
  format?: string;
  file?: string;
  description?: string;
  publisher?: string;
  published?: string;
  enabled: boolean;
  desktop: boolean;
  reason?: string;
  capabilities?: string;
  runtimeNote?: string;
  updateNote?: string;
  removed?: boolean;
  update?: OrgLibraryItem;
}
export interface OrgLibraryViewProps {
  role: 'owner' | 'admin' | 'member';
  orgName: string;
  environment: 'cloud' | 'desktop';
  tab: OrgLibraryTab;
  onTabChange: (tab: OrgLibraryTab) => void;
  state: 'ready' | 'empty' | 'loading' | 'error' | 'signed-out';
  releases: readonly OrgLibraryItem[];
  review: OrgLibraryReview;
  selected: OrgLibraryItem;
  archive: OrgLibraryItem;
  query: string;
  onQueryChange: (query: string) => void;
  notice?: string;
  busy?: boolean;
  canActivate?: boolean;
  confirmLabel?: string;
  confirmDisabled?: boolean;
  closeLabel?: string;
  /** Use the storefront header and compact release rows. */
  embedded?: boolean;
  scopeSwitch?: ReactNode;
  /** Opt in only when the product container implements exact org-wide remove and restore. */
  libraryActions?: boolean;
  dialogStyle?: CSSProperties;
  uploadContent: ReactNode;
  onReview: (review: OrgLibraryReview, item?: OrgLibraryItem) => void;
  onClose: () => void;
  onConfirm: () => void;
  onRetry: () => void;
  onProvenance: (item: OrgLibraryItem) => void;
}

/** The approved library composition. Transport, file reading and mutations belong to the container. */
export function OrgLibraryView({
  role,
  orgName,
  environment,
  tab,
  onTabChange,
  state,
  releases,
  review,
  selected,
  archive,
  query,
  onQueryChange,
  notice,
  busy,
  canActivate = true,
  confirmLabel,
  confirmDisabled,
  closeLabel,
  embedded = false,
  scopeSwitch,
  libraryActions = false,
  dialogStyle,
  uploadContent,
  onReview: requestReview,
  onClose,
  onConfirm,
  onRetry,
  onProvenance,
}: OrgLibraryViewProps) {
  const t = useT();
  const returnFocus = useRef<HTMLElement | null>(null);
  const onReview: OrgLibraryViewProps['onReview'] = (next, item) => {
    if (document.activeElement instanceof HTMLElement && document.activeElement.tagName === 'BUTTON') {
      returnFocus.current = document.activeElement;
    }
    requestReview(next, item);
  };
  const desktop = environment === 'desktop';
  const personal = tab === 'personal';
  const personalTitle = t('webDashboard.personalLibrary.title', 'Personal library');
  const privateNote = desktop
    ? t(
        'webDashboard.personalLibrary.desktop',
        'Only you can access these plugins. Changes apply only to this computer.',
      )
    : t(
        'webDashboard.personalLibrary.cloud',
        'Only you can access these plugins. Uploads stay off until you enable them. Only agent plugins can run in Cloud.',
      );
  const removeLabel = t('webDashboard.personalLibrary.remove', 'Remove from personal library');
  const restoreLabel = t('webDashboard.personalLibrary.restore', 'Restore private release');
  const disableLabel = t('webDashboard.personalLibrary.disable', 'Disable in my Cloud sessions');
  const personalAction =
    review === 'remove-library'
      ? removeLabel
      : review === 'restore'
        ? restoreLabel
        : review === 'remove'
          ? desktop
            ? t('webDashboard.plugins.library.removeFromThisComputer', 'Remove from this computer')
            : disableLabel
          : review === 'update'
            ? desktop
              ? t('webDashboard.personalLibrary.updateLocal', 'Update on this computer')
              : t('webDashboard.personalLibrary.update', 'Update in my Cloud sessions')
            : review === 'enable'
              ? desktop
                ? t('webDashboard.plugins.library.enableOnThisComputer', 'Enable on this computer')
                : t('webDashboard.personalLibrary.enable', 'Enable in my Cloud sessions')
              : t('webDashboard.personalLibrary.upload', 'Upload to personal library');
  const canManage = canActivate && (personal || desktop || role !== 'member');
  const canUpload = !desktop && canManage;
  const provenance = (item: OrgLibraryItem, published = false, upload = false) => {
    const library = t('webDashboard.plugins.library.orgLibrary', '{org} library', { org: orgName });
    const uploader = item.publisher
      ? t('webDashboard.plugins.library.uploader', 'Uploaded by {publisher}', { publisher: item.publisher })
      : undefined;
    return (
      upload
        ? [uploader, library, item.format]
        : [library, item.format, uploader, published ? item.published : undefined]
    )
      .filter(Boolean)
      .join(' · ');
  };
  const mutationAllowed =
    review === 'upload' || review === 'zip' || review === 'tgz' || review === 'remove-library' || review === 'restore'
      ? canUpload
      : canManage;
  const shown = releases.filter(
    (plugin) =>
      (tab !== 'mine' || (plugin.enabled && !plugin.removed)) &&
      plugin.name.toLowerCase().includes(query.toLowerCase()),
  );
  const firstReview = shown.find((plugin) => !plugin.removed && !plugin.enabled && (desktop || !plugin.desktop));
  const signedOut = (
    <EmptyState
      icon={<LockIcon />}
      title={t('webDashboard.account.signIn', 'Sign in with Po')}
      description={t(
        'webDashboard.orgLibrary.signedOut',
        'Sign in with Po to see the plugins your organization shares.',
      )}
    />
  );
  if (state === 'signed-out') {
    if (embedded)
      return (
        <>
          {scopeSwitch}
          {signedOut}
        </>
      );
    return (
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>{t('webDashboard.plugins.library.plugins', 'Plugins')}</SettingsTitle>
        </SettingsHeader>
        {signedOut}
      </SettingsPage>
    );
  }
  const libraryHeader = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold text-po-hi">
            {tab === 'org'
              ? t('webDashboard.plugins.library.orgLibrary', '{org} library', { org: orgName })
              : t('webDashboard.plugins.library.myPlugins', 'My plugins')}
          </h2>
          <p className="text-base text-po-dim">
            {tab === 'org'
              ? t(
                  'webDashboard.plugins.library.sharedWithOrgMembersNew',
                  'Shared with {org} members. New uploads are off for everyone.',
                  { org: orgName },
                )
              : desktop
                ? t(
                    'webDashboard.plugins.library.enabledOnThisComputerChanges',
                    'Enabled on this computer. Changes here do not change {org} cloud.',
                    { org: orgName },
                  )
                : t(
                    'webDashboard.plugins.library.enabledForOrgCloudMembers',
                    'Enabled for {org} cloud. Members can view, but only owners and admins can make changes.',
                    { org: orgName },
                  )}
          </p>
          <p className="text-sm text-po-dim">
            {canUpload
              ? t(
                  'webDashboard.plugins.library.role',
                  'Your role: {role}. You can upload and manage {org} cloud plugins.',
                  { role, org: orgName },
                )
              : desktop
                ? t(
                    'webDashboard.plugins.library.yourRoleMemberYouCan',
                    'Your role: member. You can enable, update or remove plugins on this computer.',
                  )
                : t(
                    'webDashboard.plugins.library.yourRoleMemberThisCloud',
                    'Your role: member. This cloud list is read-only. Ask an owner or admin for changes.',
                  )}
          </p>
        </div>
        {canUpload && tab === 'org' ? (
          <Button
            variant={state === 'empty' || state === 'error' ? 'ghost' : 'primary'}
            onClick={() => onReview('upload')}
            disabled={busy}
          >
            {t('webDashboard.plugins.library.uploadPlugin', 'Upload plugin')}
          </Button>
        ) : null}
      </div>
      <Input
        type="search"
        aria-label={t('webDashboard.plugins.library.searchSharedPlugins', 'Search shared plugins')}
        placeholder={t('webDashboard.plugins.library.searchPlugins', 'Search plugins')}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        className="min-h-11 bg-po-panel sm:min-h-9"
      />
      <SettingsNote>
        {desktop
          ? t(
              'webDashboard.plugins.library.versionsOnThisComputerStay',
              'Versions on this computer stay pinned until you update here. Cloud admin updates do not update this computer.',
            )
          : t(
              'webDashboard.plugins.library.cloudVersionsStayPinnedUntil',
              'Cloud versions stay pinned until an owner or admin updates {org} cloud. Changes apply to the organization, not individual members.',
              { org: orgName },
            )}
      </SettingsNote>
      {notice ? (
        <p role="status" className="text-base text-po-dim">
          {notice}
        </p>
      ) : null}
    </>
  );
  const actions = (plugin: OrgLibraryItem) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          disabled={busy}
          onFocus={(event) => {
            returnFocus.current = event.currentTarget;
          }}
          variant="ghost"
          size="sm"
          className={cn(
            embedded && 'h-auto min-h-11 min-w-0 shrink flex-col items-start gap-0 p-0 text-left whitespace-normal',
          )}
          aria-label={t('webDashboard.plugins.library.actions', 'Actions for {name}', {
            name: plugin.name,
          })}
        >
          {embedded ? (
            <span className="min-w-0 max-w-full wrap-anywhere">
              <span className="block text-base font-semibold text-po-hi">{plugin.name}</span>
              <span className="block text-sm font-normal text-po-dim">
                {[plugin.description, plugin.version].filter(Boolean).join(' · ')}
              </span>
            </span>
          ) : (
            '•••'
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={() => onProvenance(plugin)}>
          {t('webDashboard.plugins.library.viewProvenance', 'View provenance')}
        </DropdownMenuItem>
        {!plugin.removed && plugin.enabled && plugin.update && canManage ? (
          <DropdownMenuItem onSelect={() => onReview('update', plugin)}>
            {t('webDashboard.plugins.library.reviewVersion', 'Review update to {version}', {
              version: plugin.update?.version ?? '',
            })}
          </DropdownMenuItem>
        ) : null}
        {!plugin.removed && plugin.enabled && canManage ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onReview('remove', plugin)}>
              {personal && !desktop
                ? disableLabel
                : desktop
                  ? t('webDashboard.plugins.library.removeFromThisComputer', 'Remove from this computer')
                  : t('webDashboard.plugins.library.removeFromOrgCloud', 'Remove from {org} cloud', {
                      org: orgName,
                    })}
            </DropdownMenuItem>
          </>
        ) : null}
        {libraryActions && canUpload ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant={plugin.removed ? 'default' : 'destructive'}
              onSelect={() => onReview(plugin.removed ? 'restore' : 'remove-library', plugin)}
            >
              {personal
                ? plugin.removed
                  ? restoreLabel
                  : removeLabel
                : plugin.removed
                  ? t('webDashboard.plugins.library.restoreRelease', 'Restore shared release')
                  : t('webDashboard.plugins.library.removeRelease', 'Remove from org library')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const libraryBody = (
    <>
      {state === 'loading' ? (
        <div
          aria-busy="true"
          aria-label={
            personal
              ? personalTitle
              : t('webDashboard.plugins.library.loadingOrganizationPlugins', 'Loading organization plugins')
          }
          className="flex flex-col gap-3"
        >
          {[0, 1, 2].map((key) => (
            <Skeleton key={key} className="h-32 rounded-lg" />
          ))}
        </div>
      ) : state === 'error' ? (
        <EmptyState
          tone="error"
          title={t('webDashboard.plugins.library.theLibraryDidnTLoad', "The library didn't load")}
          description={
            !orgName
              ? t('webDashboard.orgLibrary.failed', 'The library could not be reached.')
              : t(
                  'webDashboard.plugins.library.poCouldnTReachOrg',
                  "Po couldn't reach {org}'s library. Enabled plugins haven't changed.",
                  { org: orgName },
                )
          }
          action={{
            label: t('webDashboard.plugins.library.retry', 'Retry'),
            onAction: onRetry,
          }}
        />
      ) : state === 'empty' || shown.length === 0 ? (
        <EmptyState
          icon={<PuzzleIcon />}
          title={
            query
              ? t('webDashboard.plugins.library.noPluginsMatch', 'No plugins match')
              : tab === 'mine'
                ? t('webDashboard.plugins.library.noPluginsEnabledYet', 'No plugins enabled yet')
                : personal
                  ? t('webDashboard.personalLibrary.empty', 'No private plugins yet')
                  : t('webDashboard.plugins.library.noSharedPluginsYet', 'No shared plugins yet')
          }
          description={
            query
              ? t('webDashboard.plugins.library.tryAnotherNameOrClear', 'Try another name or clear your search.')
              : personal
                ? t(
                    'webDashboard.personalLibrary.start',
                    'Upload a ZIP or tgz archive in Cloud to use your plugin across computers.',
                  )
                : tab === 'mine'
                  ? desktop
                    ? t(
                        'webDashboard.plugins.library.browseTheOrgLibraryAnd',
                        'Browse the org library and explicitly enable a plugin on this computer.',
                      )
                    : t(
                        'webDashboard.plugins.library.anOwnerOrAdminCan',
                        'An owner or admin can enable plugins for {org} cloud. This does not enable them on your computer.',
                        { org: orgName },
                      )
                  : canUpload
                    ? t(
                        'webDashboard.plugins.library.uploadAnAgentPluginZip',
                        'Upload an agent plugin ZIP or a Po plugin tgz. Uploads stay off until explicitly enabled.',
                      )
                    : t(
                        'webDashboard.plugins.library.memberUploadGuidance',
                        'An owner or admin can upload plugins for {org}. Uploading does not activate them.',
                        { org: orgName },
                      )
          }
          {...(query
            ? {
                secondaryAction: {
                  label: t('webDashboard.plugins.library.clearSearch', 'Clear search'),
                  onAction: () => onQueryChange(''),
                },
              }
            : tab === 'mine'
              ? {
                  action: {
                    label: t('webDashboard.plugins.library.browseOrgLibrary', 'Browse org library'),
                    onAction: () => onTabChange('org'),
                  },
                }
              : canUpload
                ? {
                    action: {
                      label: t('webDashboard.plugins.library.uploadPlugin', 'Upload plugin'),
                      onAction: () => onReview('upload'),
                    },
                  }
                : {})}
        />
      ) : (
        <ul
          aria-label={
            personal
              ? personalTitle
              : tab === 'org'
                ? t('webDashboard.plugins.library.organizationPlugins', 'Organization plugins')
                : desktop
                  ? t('webDashboard.plugins.library.pluginsEnabledOnThisComputer', 'Plugins enabled on this computer')
                  : t('webDashboard.plugins.library.pluginsEnabledForOrgCloud', 'Plugins enabled for {org} cloud', {
                      org: orgName,
                    })
          }
          className={cn(!embedded && 'flex flex-col gap-3')}
        >
          {shown.map((plugin) =>
            embedded ? (
              <li
                key={plugin.id}
                className="flex min-h-14 items-center justify-between gap-3 border-b border-po-border-soft py-3"
              >
                {actions(plugin)}
                {plugin.removed ? (
                  personal ? (
                    t('webDashboard.personalLibrary.removed', 'Removed from personal library')
                  ) : (
                    t('webDashboard.plugins.library.removed', 'Removed from org library')
                  )
                ) : plugin.desktop && !desktop ? (
                  <span title={plugin.reason}>{t('webDashboard.plugins.library.desktopOnly', 'Desktop only')}</span>
                ) : plugin.enabled ? (
                  t('webDashboard.plugins.library.enabled', 'Enabled')
                ) : canManage ? (
                  <Button
                    disabled={busy}
                    variant={plugin === firstReview ? 'primary' : 'outline'}
                    className="max-w-1/2 h-auto min-h-8 wrap-anywhere whitespace-normal"
                    onClick={() => onReview('enable', plugin)}
                  >
                    {desktop
                      ? t('webDashboard.plugins.library.reviewLocal', 'Review {version} here', {
                          version: plugin.version,
                        })
                      : t('webDashboard.plugins.library.reviewRelease', 'Review {version}', {
                          version: plugin.version,
                        })}
                  </Button>
                ) : (
                  t('webDashboard.plugins.library.off', 'Off')
                )}
              </li>
            ) : (
              <li key={plugin.id}>
                <article className="flex flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4">
                  <div className="flex items-start gap-3">
                    <PluginMark icon="puzzle" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <h3 className="text-base font-semibold text-po-hi">
                        {plugin.name} <span className="font-normal text-po-dim">{plugin.version}</span>
                      </h3>
                      {plugin.description ? <p className="text-base">{plugin.description}</p> : null}
                      <p className="text-sm text-po-dim">{provenance(plugin, true)}</p>
                      {plugin.file ? <p className="break-all font-mono text-sm text-po-dim">{plugin.file}</p> : null}
                    </div>
                    {actions(plugin)}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <StatusBadge tone={plugin.enabled ? 'ok' : 'neutral'}>
                      {plugin.removed
                        ? t('webDashboard.plugins.library.removed', 'Removed from org library')
                        : plugin.desktop && !desktop
                          ? t('webDashboard.plugins.library.desktopOnly', 'Desktop only')
                          : plugin.enabled
                            ? desktop
                              ? t('webDashboard.plugins.library.enabledOnThisComputer', 'Enabled on this computer')
                              : t('webDashboard.plugins.library.enabledForOrgCloud', 'Enabled for {org} cloud', {
                                  org: orgName,
                                })
                            : desktop
                              ? t('webDashboard.plugins.library.offOnThisComputer', 'Off on this computer')
                              : t('webDashboard.plugins.library.offInOrgCloud', 'Off in {org} cloud', {
                                  org: orgName,
                                })}
                    </StatusBadge>
                    {plugin.removed ? null : plugin.desktop && !desktop ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-sm text-po-dim">{plugin.reason}</span>
                        {canManage ? (
                          <Button size="sm" disabled aria-describedby={`desktop-plugin-reason-${plugin.id}`}>
                            {t('webDashboard.plugins.library.enableForOrgCloud', 'Enable for {org} cloud', {
                              org: orgName,
                            })}
                          </Button>
                        ) : null}
                        <span id={`desktop-plugin-reason-${plugin.id}`} className="sr-only">
                          {t(
                            'webDashboard.plugins.library.thisReleaseRequiresADesktop',
                            'This release requires a desktop host.',
                          )}
                        </span>
                      </div>
                    ) : canManage ? (
                      plugin.enabled && plugin.update ? (
                        <Button disabled={busy} variant="outline" size="sm" onClick={() => onReview('update', plugin)}>
                          {desktop
                            ? t('webDashboard.plugins.library.reviewUpdateHere', 'Review update here')
                            : t('webDashboard.plugins.library.reviewCloudUpdate', 'Review cloud update')}
                        </Button>
                      ) : !plugin.enabled ? (
                        <Button disabled={busy} size="sm" onClick={() => onReview('enable', plugin)}>
                          {desktop
                            ? t('webDashboard.plugins.library.enableOnThisComputer', 'Enable on this computer')
                            : t('webDashboard.plugins.library.enableForOrgCloud', 'Enable for {org} cloud', {
                                org: orgName,
                              })}
                        </Button>
                      ) : null
                    ) : null}
                  </div>
                  {plugin.runtimeNote ? <p className="text-sm text-po-dim">{plugin.runtimeNote}</p> : null}
                  {plugin.updateNote ? <p className="text-sm text-po-dim">{plugin.updateNote}</p> : null}
                </article>
              </li>
            ),
          )}
        </ul>
      )}
    </>
  );
  return (
    <>
      {embedded ? (
        <>
          <header className="flex flex-wrap items-center gap-2 border-b border-po-border bg-po-panel px-4 py-3 sm:px-8">
            <strong className="mr-2 text-xl">{t('webDashboard.plugins.library.plugins', 'Plugins')}</strong>
            {(['org', 'personal', 'mine'] as const).map((value) => (
              <Button
                key={value}
                variant="ghost"
                aria-pressed={tab === value}
                className={cn(tab === value && 'bg-po-tint-green text-po-green')}
                onClick={() => onTabChange(value)}
              >
                {value === 'personal'
                  ? personalTitle
                  : value === 'org'
                    ? t('webDashboard.plugins.library.orgTab', 'Org library')
                    : t('webDashboard.plugins.library.myPlugins', 'My plugins')}
              </Button>
            ))}
            <Input
              className="order-last w-full sm:order-none sm:ml-auto sm:w-56"
              type="search"
              aria-label={t('webDashboard.plugins.library.searchPlugins', 'Search plugins')}
              placeholder={t('webDashboard.plugins.library.searchPlugins', 'Search plugins')}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
            />
            {scopeSwitch}
          </header>
          <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6 sm:px-10">
            {orgName && (
              <>
                <h1 className="wrap-anywhere text-3xl font-semibold">
                  {personal
                    ? personalTitle
                    : t('webDashboard.plugins.library.orgLibrary', '{org} library', { org: orgName })}
                </h1>
                <p className="wrap-anywhere">
                  {personal
                    ? privateNote
                    : desktop
                      ? t(
                          'webDashboard.plugins.library.localPins',
                          'Changes apply only to this computer. Cloud updates do not change your local versions.',
                        )
                      : canManage
                        ? t(
                            'webDashboard.plugins.library.reviewEveryone',
                            'Review the exact release before enabling it for everyone in {org}.',
                            { org: orgName },
                          )
                        : t(
                            'webDashboard.plugins.library.browseOnly',
                            'You can browse. An owner or admin manages plugins for everyone in {org}.',
                            { org: orgName },
                          )}
                </p>
              </>
            )}
            {notice && (
              <p role="status" className="wrap-anywhere">
                {notice}
              </p>
            )}
            {libraryBody}
            <p className="text-po-dim">
              {t('webDashboard.plugins.library.independent', 'Desktop downloads are separate from local activation.')}
            </p>
            {canUpload && tab !== 'mine' && shown.length > 0 && (
              <Button variant="outline" className="self-start" onClick={() => onReview('upload')} disabled={busy}>
                {t('webDashboard.plugins.library.uploadPlugin', 'Upload plugin')}
              </Button>
            )}
          </main>
        </>
      ) : (
        <SettingsPage className="gap-6">
          <SettingsHeader>
            <SettingsTitle>{t('webDashboard.plugins.library.plugins', 'Plugins')}</SettingsTitle>
            <SettingsDescription>
              {desktop
                ? t(
                    'webDashboard.plugins.library.chooseWhichSharedPluginsTo',
                    'Choose which shared plugins to enable on this computer.',
                  )
                : t(
                    'webDashboard.plugins.library.cloudPluginsAreEnabledOrganization',
                    'Cloud plugins are enabled organization-wide by an owner or admin.',
                  )}
            </SettingsDescription>
          </SettingsHeader>
          <Tabs
            value={tab}
            onValueChange={(value) => onTabChange(value as OrgLibraryTab)}
            className="flex flex-col gap-6"
          >
            <TabsList
              aria-label={t('webDashboard.plugins.library.pluginLibrary', 'Plugin library')}
              className="self-start"
            >
              <TabsTrigger value="org">{t('webDashboard.plugins.library.orgLibraryTab', 'Org library')}</TabsTrigger>
              <TabsTrigger value="mine">{t('webDashboard.plugins.library.myPlugins', 'My plugins')}</TabsTrigger>
            </TabsList>
            {libraryHeader}
            <TabsContent value={tab}>{libraryBody}</TabsContent>
          </Tabs>
        </SettingsPage>
      )}
      <Dialog open={review !== null} onOpenChange={(open) => !open && !busy && onClose()}>
        {review !== null ? (
          <DialogContent
            width="md"
            style={dialogStyle}
            onCloseAutoFocus={(event) => {
              if (returnFocus.current?.isConnected) {
                event.preventDefault();
                returnFocus.current.focus();
              }
            }}
          >
            <DialogHeader dismissible closeLabel={closeLabel ?? t('webDashboard.plugins.library.close', 'Close')}>
              <div className="flex flex-col gap-1">
                <DialogTitle>
                  {personal
                    ? personalAction
                    : review === 'remove-library'
                      ? t('webDashboard.plugins.library.removeLibraryTitle', 'Remove {name} from {org} library?', {
                          name: selected.name,
                          org: orgName,
                        })
                      : review === 'restore'
                        ? t('webDashboard.plugins.library.restoreTitle', 'Restore {name} to {org} library?', {
                            name: selected.name,
                            org: orgName,
                          })
                        : review === 'upload' || review === 'zip' || review === 'tgz'
                          ? t('webDashboard.plugins.library.uploadToOrgLibrary', 'Upload to {org} library', {
                              org: orgName,
                            })
                          : review === 'enable'
                            ? desktop
                              ? t('webDashboard.plugins.library.enableTitleLocal', 'Enable {name} on this computer?', {
                                  name: selected.name,
                                })
                              : t('webDashboard.plugins.library.enableTitleCloud', 'Enable {name} for {org} cloud?', {
                                  name: selected.name,
                                  org: orgName,
                                })
                            : review === 'update'
                              ? desktop
                                ? t(
                                    'webDashboard.plugins.library.updateTitleLocal',
                                    'Update {name} on this computer?',
                                    {
                                      name: selected.name,
                                    },
                                  )
                                : t('webDashboard.plugins.library.updateTitleCloud', 'Update {name} for {org} cloud?', {
                                    name: selected.name,
                                    org: orgName,
                                  })
                              : desktop
                                ? t(
                                    'webDashboard.plugins.library.removeTitleLocal',
                                    'Remove {name} from this computer?',
                                    {
                                      name: selected.name,
                                    },
                                  )
                                : t(
                                    'webDashboard.plugins.library.removeTitleCloud',
                                    'Remove {name} from {org} cloud?',
                                    {
                                      name: selected.name,
                                      org: orgName,
                                    },
                                  )}
                </DialogTitle>
                <DialogDescription>
                  {personal
                    ? privateNote
                    : review === 'remove'
                      ? desktop
                        ? t(
                            'webDashboard.plugins.library.removeOnlyFromThisComputer',
                            'Remove only from this computer, not from the org library or cloud.',
                          )
                        : t(
                            'webDashboard.plugins.library.removeActivationForOrgCloud',
                            'Remove activation for {org} cloud, not the shared release from the library.',
                            { org: orgName },
                          )
                      : t(
                          'webDashboard.plugins.library.reviewThisExactReleaseBefore',
                          'Review this exact release before choosing. Nothing happens automatically.',
                        )}
                </DialogDescription>
              </div>
            </DialogHeader>
            <DialogBody className="gap-4">
              {review !== 'upload' && review !== 'zip' && review !== 'tgz' && (
                <p className="wrap-anywhere font-mono text-sm text-po-dim">
                  {review === 'update' ? selected.update?.file : selected.file}
                </p>
              )}
              {notice ? (
                <p role="status" className="text-base text-po-dim">
                  {notice}
                </p>
              ) : null}
              {personal ? (
                review === 'upload' ? (
                  uploadContent
                ) : review === 'zip' || review === 'tgz' ? (
                  <p className="wrap-anywhere">{archive.file}</p>
                ) : (
                  <>
                    <p className="wrap-anywhere">
                      {selected.name} · {selected.version}
                      {review === 'update' && <> → {selected.update?.version}</>}
                    </p>
                    {review === 'remove-library' && (
                      <SettingsNote>
                        {t(
                          'webDashboard.personalLibrary.warning',
                          'This disables the release in Cloud. Your computers lose access at their next sync.',
                        )}
                      </SettingsNote>
                    )}
                  </>
                )
              ) : review === 'remove-library' || review === 'restore' ? (
                <SettingsNote>
                  {review === 'remove-library'
                    ? t(
                        'webDashboard.plugins.library.removeLibraryWarning',
                        'Removes this exact shared release for the entire organization and disables its cloud activation. Desktop installations lose access at their next sync.',
                      )
                    : t(
                        'webDashboard.plugins.library.restoreWarning',
                        'Restores this exact shared release to the organization library. It stays off until explicitly enabled.',
                      )}
                </SettingsNote>
              ) : review === 'upload' ? (
                uploadContent
              ) : review === 'zip' || review === 'tgz' ? (
                <>
                  <p className="text-base font-semibold text-po-hi">
                    {archive.name} · {archive.version}
                  </p>
                  <p className="break-all font-mono text-sm text-po-dim">{archive.file}</p>
                  <p className="text-base">{archive.description}</p>
                  <p className="text-base text-po-dim">{archive.capabilities}</p>
                  <SettingsNote>
                    {t(
                      'webDashboard.plugins.library.sharedWithOrgOffBy',
                      'Shared with {org}, off by default. Uploading does not activate it. An owner or admin must enable it for {org} cloud. A desktop member can explicitly enable it on this computer.',
                      { org: orgName },
                    )}
                  </SettingsNote>
                  <p className="text-sm text-po-dim">{provenance(archive, false, true)}</p>
                </>
              ) : review === 'enable' ? (
                <>
                  <p className="text-base font-semibold text-po-hi">
                    {selected.name} · {selected.version}
                  </p>
                  <p className="text-base">{selected.description}</p>
                  <p className="text-base text-po-dim">{selected.capabilities}</p>
                  <p className="text-sm text-po-dim">{provenance(selected)}</p>
                  <SettingsNote>
                    {desktop
                      ? t(
                          'webDashboard.plugins.library.explicitlyEnablesThisPinnedRelease',
                          'Explicitly enables this pinned release on this computer only. Other computers and {org} cloud are unchanged. It stays pinned until you update here.',
                          { org: orgName },
                        )
                      : t(
                          'webDashboard.plugins.library.enablesThisPinnedReleaseOrganization',
                          'Enables this pinned release organization-wide for {org} cloud. Only owners and admins can change cloud activation or update its version. Desktop installations are unchanged.',
                          { org: orgName },
                        )}
                  </SettingsNote>
                </>
              ) : review === 'update' ? (
                <>
                  <dl className="grid grid-cols-2 gap-4 text-base">
                    <div>
                      <dt className="text-sm text-po-dim">
                        {t('webDashboard.plugins.library.enabledVersion', 'Enabled version')}
                      </dt>
                      <dd>{selected.version}</dd>
                    </div>
                    <div>
                      <dt className="text-sm text-po-dim">
                        {t('webDashboard.plugins.library.availableVersion', 'Available version')}
                      </dt>
                      <dd>{selected.update?.version}</dd>
                    </div>
                  </dl>
                  <p className="text-base">{selected.update?.capabilities}</p>
                  <p className="text-sm text-po-dim">{selected.update ? provenance(selected.update) : null}</p>
                  <SettingsNote>
                    {desktop
                      ? t(
                          'webDashboard.plugins.library.updatesThePinnedVersionOn',
                          'Updates the pinned version on this computer only. Other computers and {org} cloud are unchanged.',
                          { org: orgName },
                        )
                      : t(
                          'webDashboard.plugins.library.updatesThePinnedVersionOrganization',
                          'Updates the pinned version organization-wide for {org} cloud. Desktop versions stay pinned until the person on each computer updates there.',
                          { org: orgName },
                        )}
                  </SettingsNote>
                </>
              ) : (
                <>
                  <p className="text-base">
                    {desktop
                      ? t(
                          'webDashboard.plugins.library.removeLocal',
                          'Removes {name} from this computer. It does not change {org} cloud or any other computer.',
                          { name: selected.name, org: orgName },
                        )
                      : t(
                          'webDashboard.plugins.library.removeCloud',
                          'Removes {name} activation for the entire {org} cloud organization. Only owners and admins can make this change.',
                          { name: selected.name, org: orgName },
                        )}
                  </p>
                  <SettingsNote>
                    {t(
                      'webDashboard.plugins.library.theSharedReleaseStaysIn',
                      'The shared release stays in {org} library. Removing activation does not delete the shared release.',
                      { org: orgName },
                    )}
                  </SettingsNote>
                </>
              )}
            </DialogBody>
            <DialogFooter className="justify-end px-4 pb-4">
              <Button disabled={busy} variant="ghost" onClick={onClose}>
                {t('webDashboard.plugins.library.cancel', 'Cancel')}
              </Button>
              {review !== 'upload' || confirmLabel ? (
                <Button
                  variant={review === 'remove' || review === 'remove-library' ? 'danger' : 'primary'}
                  onClick={onConfirm}
                  disabled={busy || confirmDisabled || !mutationAllowed}
                >
                  {confirmLabel ??
                    (personal ? personalAction : undefined) ??
                    (review === 'remove-library'
                      ? t('webDashboard.plugins.library.removeRelease', 'Remove from org library')
                      : review === 'restore'
                        ? t('webDashboard.plugins.library.restoreRelease', 'Restore shared release')
                        : review === 'zip' || review === 'tgz'
                          ? t('webDashboard.plugins.library.uploadKeepOff', 'Upload, keep off')
                          : review === 'enable'
                            ? desktop
                              ? t('webDashboard.plugins.library.enableOnThisComputer', 'Enable on this computer')
                              : t('webDashboard.plugins.library.enableForOrgCloud', 'Enable for {org} cloud', {
                                  org: orgName,
                                })
                            : review === 'update'
                              ? desktop
                                ? t('webDashboard.plugins.library.updateLocal', 'Update here to {version}', {
                                    version: selected.update?.version ?? '',
                                  })
                                : t('webDashboard.plugins.library.updateCloud', 'Update {org} cloud to {version}', {
                                    org: orgName,
                                    version: selected.update?.version ?? '',
                                  })
                              : desktop
                                ? t('webDashboard.plugins.library.removeFromThisComputer', 'Remove from this computer')
                                : t('webDashboard.plugins.library.removeFromOrgCloud', 'Remove from {org} cloud', {
                                    org: orgName,
                                  }))}
                </Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
