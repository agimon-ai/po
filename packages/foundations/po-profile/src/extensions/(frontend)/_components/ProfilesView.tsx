import { useT } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Badge,
  Button,
  ChevronRightIcon,
  EmptyState,
  LockIcon,
  Panel,
  PanelHeader,
  PlusIcon,
} from '@agimon-ai/po-web-components';

import {
  profileFacts,
  type ProfileDefault,
  type ProfileOverview,
  type ProfileRow,
  type ProfilesViewProps,
  type ProfileTileProps,
} from './profileViewTypes';

function isDefaultProfile(profile: ProfileRow, defaultProfile?: ProfileDefault): boolean {
  if (!defaultProfile) return false;
  return defaultProfile.name !== undefined
    ? defaultProfile.name === profile.name
    : defaultProfile.displayName === profile.displayName;
}

function ProfileIdentity({ profile }: { profile: ProfileRow }) {
  return (
    <>
      <span aria-hidden="true">
        <AgentAvatar name={profile.displayName} seed={profile.name} image={profile.icon} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-base font-medium text-po-hi">{profile.displayName}</span>
        {profile.role ? <span className="block break-words text-sm text-po-dim">{profile.role}</span> : null}
      </span>
    </>
  );
}

function ProfileDetail({
  profile,
  isDefault,
  editActions,
}: {
  profile: ProfileOverview;
  isDefault: boolean;
  editActions?: ProfilesViewProps['editActions'];
}) {
  const t = useT();
  const facts = profileFacts(profile, t).filter(([, value]) => value !== undefined);
  const showPersona = Boolean(profile.persona?.length || editActions?.persona);
  const showFacts = Boolean(facts.length || editActions?.settings);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Panel className="flex flex-col divide-y divide-po-border-soft">
        <div className="flex flex-wrap items-start gap-4 p-5">
          <span aria-hidden="true" className="pt-0.5">
            <AgentAvatar name={profile.displayName} seed={profile.name} image={profile.icon} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="break-words text-xl font-semibold text-po-hi">{profile.displayName}</h2>
              {isDefault ? <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge> : null}
              <Badge>{profile.source}</Badge>
            </div>
            {profile.role ? <p className="text-base text-po-dim">{profile.role}</p> : null}
            {profile.contact ? <p className="break-words text-sm text-po-dim">{profile.contact}</p> : null}
          </div>
          {editActions?.identity ? (
            <Button variant="outline" size="sm" onClick={editActions.identity}>
              {t('profile.ui.editIdentity', 'Edit identity')}
            </Button>
          ) : null}
        </div>
        {profile.readOnlyReason ? (
          <div className="flex items-center gap-2 bg-po-deep px-5 py-2.5 text-sm text-po-dim">
            <LockIcon aria-hidden className="size-3.5 shrink-0" />
            <p className="min-w-0">{profile.readOnlyReason}</p>
          </div>
        ) : null}
      </Panel>
      {showPersona ? (
        <Panel>
          <PanelHeader className="justify-between border-b border-po-border-soft px-4 py-2.5">
            <h3 className="text-base font-semibold text-po-hi">{t('profile.ui.persona', 'Persona')}</h3>
            {editActions?.persona ? (
              <Button variant="outline" size="sm" onClick={editActions.persona}>
                {t('profile.ui.editPersona', 'Edit persona')}
              </Button>
            ) : null}
          </PanelHeader>
          {profile.persona?.length ? (
            <div className="divide-y divide-po-border-soft">
              {profile.persona.map(({ file, text }) => (
                <div key={file} className="flex flex-col gap-1.5 p-4">
                  <p className="font-mono text-sm text-po-dim">{file}</p>
                  <p className="whitespace-pre-wrap break-words text-base leading-relaxed text-po-hi">{text}</p>
                </div>
              ))}
            </div>
          ) : (
            <p className="p-4 text-sm text-po-dim">
              {t('profile.ui.noPersonaInstructionsYet', 'No persona instructions yet.')}
            </p>
          )}
        </Panel>
      ) : null}
      {profile.playbook || editActions?.playbook ? (
        <Panel>
          <PanelHeader className="justify-between border-b border-po-border-soft px-4 py-2.5">
            <h3 className="text-base font-semibold text-po-hi">{t('profile.ui.playbook', 'Playbook')}</h3>
            {editActions?.playbook ? (
              <Button variant="outline" size="sm" onClick={editActions.playbook}>
                {t('profile.ui.editPlaybook', 'Edit playbook')}
              </Button>
            ) : null}
          </PanelHeader>
          <p className="whitespace-pre-wrap break-words p-4 text-base leading-relaxed text-po-hi">
            {profile.playbook || t('profile.ui.noPlaybookInstructionsYet', 'No playbook instructions yet.')}
          </p>
        </Panel>
      ) : null}
      {showFacts ? (
        <Panel>
          <PanelHeader className="justify-between border-b border-po-border-soft px-4 py-2.5">
            <h3 className="text-base font-semibold text-po-hi">{t('profile.ui.startsWith', 'Starts with')}</h3>
            {editActions?.settings ? (
              <Button variant="outline" size="sm" onClick={editActions.settings}>
                {t('profile.ui.editStartSettings', 'Edit start settings')}
              </Button>
            ) : null}
          </PanelHeader>
          {facts.length ? (
            <dl className="divide-y divide-po-border-soft">
              {facts.map(([label, value]) => (
                <div
                  key={label}
                  className="grid grid-cols-1 gap-x-4 gap-y-0.5 px-4 py-3 text-base sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-center"
                >
                  <dt className="text-sm text-po-dim">{label}</dt>
                  <dd className="min-w-0 break-words text-po-hi">
                    {label === t('profile.fact.checkins', 'Check-ins') ? <Badge tone="magenta">{value}</Badge> : value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="p-4 text-sm text-po-dim">
              {t('profile.ui.usesYourDefaultStartSettings', 'Uses your default start settings.')}
            </p>
          )}
        </Panel>
      ) : null}
    </div>
  );
}

/** Props-only profile catalog and About view. No transport or file writes. */
export function ProfilesView(props: ProfilesViewProps) {
  const t = useT();
  const { profiles, selected, detailState, unavailable, defaultProfile, hideTitle } = props;
  const hasDetail = selected !== undefined || detailState !== undefined;
  return (
    <section aria-label={t('profile.ui.profiles', 'Profiles')} className="@container flex min-w-0 flex-col gap-5">
      {hideTitle ? (
        props.onCreate ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-po-dim">{props.scope}</p>
            <Button variant="primary" onClick={props.onCreate}>
              <PlusIcon aria-hidden className="size-4" />
              {t('profile.ui.newProfile', 'New profile')}
            </Button>
          </div>
        ) : null
      ) : (
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h1 className="text-2xl font-semibold text-po-hi">{t('profile.ui.profiles', 'Profiles')}</h1>
            <p className="text-base text-po-dim">{props.scope}</p>
          </div>
          {props.onCreate ? (
            <Button variant="primary" onClick={props.onCreate}>
              <PlusIcon aria-hidden className="size-4" />
              {t('profile.ui.newProfile', 'New profile')}
            </Button>
          ) : null}
        </header>
      )}
      {defaultProfile ? (
        <Panel className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-base">
            <span className="text-sm text-po-dim">
              {t('profile.ui.newSessionsStartWith', 'New sessions start with')}
            </span>
            <span className="font-semibold text-po-hi">{defaultProfile.displayName}</span>
            <span className="text-sm text-po-dim">{defaultProfile.source}</span>
          </p>
          {props.onEditDefault ? (
            <Button
              variant="outline"
              size="sm"
              aria-label={t('profile.ui.changeDefaultProfile', 'Change default profile')}
              onClick={props.onEditDefault}
            >
              {t('profile.ui.change', 'Change')}
            </Button>
          ) : null}
        </Panel>
      ) : null}
      {unavailable ? (
        <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-po-dim">
          <p>{t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}</p>
          {props.onRetry ? (
            <Button variant="outline" size="sm" onClick={props.onRetry}>
              {t('profile.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {profiles === undefined ? (
        <p role="status" className="text-sm text-po-dim">
          {t('profile.ui.loadingProfiles', 'Loading profiles…')}
        </p>
      ) : profiles.length === 0 ? (
        unavailable ? null : (
          <EmptyState
            title={t('profile.ui.noProfilesYet', 'No profiles yet')}
            description={t(
              'profile.ui.profilesAvailableHereWillAppearInThisList',
              'Profiles available here will appear in this list.',
            )}
          />
        )
      ) : (
        <div
          className={
            hasDetail
              ? 'grid min-w-0 items-start gap-5 @2xl:grid-cols-[minmax(16rem,19rem)_minmax(0,1fr)]'
              : 'flex min-w-0 flex-col gap-4'
          }
        >
          <Panel
            asChild
            className="data-selected:hidden @2xl:data-selected:block"
            data-selected={hasDetail ? '' : undefined}
          >
            <ul
              aria-label={t('profile.ui.availableProfiles', 'Available profiles')}
              className="divide-y divide-po-border-soft"
            >
              {profiles.map((profile) => {
                const isSelected = selected?.name === profile.name;
                return (
                  <li key={profile.name}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      className="relative flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-po-deep/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-po-green aria-pressed:bg-po-deep aria-pressed:before:absolute aria-pressed:before:inset-y-2 aria-pressed:before:left-0 aria-pressed:before:w-0.5 aria-pressed:before:rounded-r aria-pressed:before:bg-po-green"
                      onClick={() => props.onSelect(profile.name)}
                    >
                      <ProfileIdentity profile={profile} />
                      <span className="flex shrink-0 items-center gap-1.5">
                        <Badge>{profile.source}</Badge>
                        <ChevronRightIcon aria-hidden className="size-4 text-po-faint" />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Panel>
          {hasDetail ? (
            <div className="flex min-w-0 flex-col gap-3">
              <Button variant="ghost" size="sm" className="self-start @2xl:hidden" onClick={props.onBack}>
                {t('profile.ui.backToProfiles', 'Back to profiles')}
              </Button>
              {selected ? (
                <ProfileDetail
                  profile={selected}
                  isDefault={isDefaultProfile(selected, defaultProfile)}
                  editActions={props.editActions}
                />
              ) : (
                <Panel className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-po-dim">
                  <p role="status">
                    {detailState === 'failed'
                      ? t('profile.ui.couldNotLoadThisProfile', 'Could not load this profile.')
                      : t('profile.ui.loadingProfile', 'Loading profile…')}
                  </p>
                  {detailState === 'failed' && props.onRetryDetail ? (
                    <Button variant="outline" size="sm" onClick={props.onRetryDetail}>
                      {t('profile.ui.tryAgain', 'Try again')}
                    </Button>
                  ) : null}
                </Panel>
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** A dashboard tile body. The dashboard owns the title, frame, and outer padding. */
export function ProfileTile({ profiles, defaultProfile, unavailable, onOpen }: ProfileTileProps) {
  const t = useT();
  const defaultShown = Boolean(
    defaultProfile && profiles?.some((profile) => isDefaultProfile(profile, defaultProfile)),
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {profiles === undefined ? (
        <p role="status" className="text-sm text-po-dim">
          {t('profile.ui.loadingProfiles', 'Loading profiles…')}
        </p>
      ) : profiles.length ? (
        <ul className="divide-y divide-po-border-soft">
          {profiles.map((profile) => {
            const showDefault = isDefaultProfile(profile, defaultProfile);
            return (
              <li key={profile.name} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                <ProfileIdentity profile={profile} />
                <span className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                  {showDefault ? <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge> : null}
                  <Badge>{profile.source}</Badge>
                </span>
              </li>
            );
          })}
        </ul>
      ) : unavailable ? null : (
        <p className="text-sm text-po-dim">
          {t('profile.ui.noProfilesAvailableHereYet', 'No profiles available here yet.')}
        </p>
      )}
      {unavailable ? (
        <p role="status" className="text-sm text-po-dim">
          {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
        </p>
      ) : null}
      {defaultProfile && !defaultShown ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-po-border-soft pt-2.5 text-sm text-po-dim">
          <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge>
          <span className="font-medium text-po-hi">{defaultProfile.displayName}</span>
          <span>{defaultProfile.source}</span>
        </div>
      ) : null}
      <div className="pt-0.5">
        <Button variant="outline" size="sm" onClick={onOpen}>
          {t('profile.ui.viewProfiles', 'View profiles')}
        </Button>
      </div>
    </div>
  );
}
