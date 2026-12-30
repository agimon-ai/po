import { useT, useLocale } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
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
  DropdownMenuTrigger,
  EmptyState,
  GlobeIcon,
  KebabIcon,
  LoadingState,
  Panel,
  TrashIcon,
} from '@agimon-ai/po-web-components';

import type { BrowserProfilesViewProps } from '../../../../types/browserProfiles';

/** The Browser profiles settings page: one card per saved profile, each with its own menu. */
export function BrowserProfilesView(props: BrowserProfilesViewProps) {
  const t = useT();
  const locale = useLocale();
  const updated = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  const { profiles, loadError, deleteError, confirming, deleting, openMenu } = props;
  return (
    <div data-testid="browser-profiles" className="@container flex flex-col gap-3">
      {deleteError ? (
        <div role="alert" className="flex items-center gap-2">
          <AlertIcon aria-hidden className="size-4 shrink-0 text-po-red" />
          <p className="text-sm text-po-text">{deleteError}</p>
        </div>
      ) : null}
      {loadError && profiles !== undefined ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <AlertIcon aria-hidden className="size-4 shrink-0 text-po-red" />
          <p className="text-sm text-po-text">{loadError}</p>
          <Button size="sm" variant="ghost" onClick={props.onRetry}>
            {t('browse.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : null}
      {profiles === undefined && loadError ? (
        <EmptyState
          size="compact"
          tone="error"
          title={t('browse.ui.poCouldNotReadYourBrowserProfiles', 'Po could not read your browser profiles.')}
          description={loadError}
          secondaryAction={{ label: t('browse.ui.tryAgain', 'Try again'), onAction: () => props.onRetry?.() }}
        />
      ) : profiles === undefined ? (
        <LoadingState size="compact" rows={2} label={t('browse.ui.loadingProfiles', 'Loading profiles')} />
      ) : profiles.length === 0 ? (
        <EmptyState
          title={t('browse.ui.noBrowserProfilesYet', 'No browser profiles yet')}
          description={t('browse.ui.poSavesOneWhenATaskSignsInToASite', 'Po saves one when a task signs in to a site.')}
          className="py-12"
        />
      ) : (
        <ul
          aria-label={t('browse.ui.browserProfiles', 'Browser profiles')}
          className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3"
        >
          {profiles.map((profile) => (
            <Panel asChild key={profile.name} className="flex min-w-0 items-start gap-3 py-3 pr-1 pl-3">
              <li data-testid={`browser-profile-${profile.name}`} aria-busy={deleting === profile.name}>
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-po-deep">
                  <GlobeIcon aria-hidden className="size-4 text-po-dim" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-base font-semibold text-po-hi">{profile.name}</span>
                  <span className="truncate text-sm text-po-dim">
                    {deleting === profile.name
                      ? t('browse.ui.deletingProgress', 'Deleting…')
                      : profile.lastUsedAt
                        ? t('browse.profile.lastUsed', 'Last used {date}', {
                            date: updated.format(new Date(profile.lastUsedAt)),
                          })
                        : t('browse.profile.updated', 'Updated {date}', {
                            date: updated.format(new Date(profile.updatedAt)),
                          })}
                  </span>
                </span>
                <DropdownMenu modal={false} defaultOpen={openMenu === profile.name}>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t('browse.actions.manage', 'Manage {name}', { name: profile.name })}
                      disabled={deleting !== undefined}
                    >
                      <KebabIcon className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem variant="destructive" onSelect={() => props.onAskDelete?.(profile.name)}>
                      <TrashIcon className="size-3.5" />
                      {t('browse.ui.deleteProfile', 'Delete profile')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            </Panel>
          ))}
        </ul>
      )}
      <Dialog open={confirming !== undefined} onOpenChange={(open) => (open ? undefined : props.onCancelDelete?.())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('browse.ui.deleteNameQuestion', 'Delete {name}?', { name: confirming ?? '' })}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'browse.ui.itsSavedSignInsCookiesAndFingerprintAreRemovedPoSignsInAgainTheNextTimeATaskNeedsIt',
                'Its saved sign-ins, cookies and fingerprint are removed. Po signs in again the next time a task needs it.',
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button onClick={props.onCancelDelete}>{t('browse.ui.keepProfile', 'Keep profile')}</Button>
            <Button
              variant="danger-outline"
              disabled={deleting !== undefined}
              onClick={() => (confirming === undefined ? undefined : props.onConfirmDelete?.(confirming))}
            >
              {t('browse.ui.deleteProfile', 'Delete profile')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
