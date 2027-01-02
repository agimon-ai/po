import { useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  agentInitials,
  AlertIcon,
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EditIcon,
  EmptyState,
  FileIcon,
  GlobeIcon,
  Input,
  KebabIcon,
  Label,
  LightbulbIcon,
  LoadingState,
  LockIcon,
  Markdown,
  MessageIcon,
  Panel,
  PanelHeader,
  PlusIcon,
  ReferenceChip,
  SearchIcon,
  SendIcon,
  SparklesIcon,
  Switch,
  TabsList,
  Tabs,
  TabsTrigger,
  TargetIcon,
  TaskIcon,
  Textarea,
  TrashIcon,
  UserIcon,
  type ReferenceRenderer,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { PERSONA_PRESETS } from '../../../constants/personaPresets';
import { PROFILE_BIO_MAX_CHARS } from '../../../constants/profileManagement';
import {
  advancedSummary,
  personaPresetCopy,
  CHECK_IN_OPTIONS,
  DEFAULT_CHECK_IN_INTERVAL,
  checkInIntervalLabel,
  type CheckInIntervalId,
  type CheckInValues,
  deriveProfileHandle,
  editProfileValues,
  type EditProfileValues,
  type NewProfileValues,
  objectiveTarget,
  type SaveResult,
  socialHandle,
  type SocialMemoryItem,
  type SocialProfileItem,
  type SocialTab,
} from './profileSocialTypes';
import { profileFacts } from './profileViewTypes';

const AVATAR_TINT: Readonly<Record<SocialProfileItem['avatarTint'], string>> = {
  green: 'bg-po-tint-green',
  blue: 'bg-po-tint-blue',
  violet: 'bg-po-tint-violet',
  teal: 'bg-po-tint-teal',
};

const VIBE_ICON: Readonly<Record<string, ReactNode>> = {
  focused: <TargetIcon aria-hidden className="size-4 text-po-green" />,
  friendly: <UserIcon aria-hidden className="size-4 text-po-green" />,
  creative: <SparklesIcon aria-hidden className="size-4 text-po-green" />,
  persuasive: <SendIcon aria-hidden className="size-4 text-po-green" />,
};

const TAB_TRIGGER =
  'shrink-0 whitespace-nowrap rounded-none border-b-2 border-transparent px-1 py-3 data-[state=active]:border-po-green data-[state=active]:bg-transparent data-[state=active]:text-po-hi';

export function ProfileFace({
  profile,
  size = 'hero',
  selected = false,
}: {
  profile: Pick<SocialProfileItem, 'displayName' | 'avatarTint' | 'activeState' | 'readOnlyReason' | 'icon'>;
  size?: 'strip' | 'hero' | 'compact';
  selected?: boolean;
}) {
  const t = useT();
  const sizeClass = size === 'hero' ? 'size-16' : size === 'strip' ? 'size-12' : 'size-10';
  const fallbackTextClass = size === 'hero' ? 'text-xl' : size === 'strip' ? 'text-base' : 'text-sm';
  const ringClass =
    size === 'hero'
      ? 'ring-4 ring-po-panel'
      : selected
        ? 'ring-2 ring-po-green ring-offset-2 ring-offset-po-bg'
        : 'ring-1 ring-po-border-soft';

  return (
    <span className="relative inline-flex shrink-0">
      <Avatar className={`${sizeClass} ${AVATAR_TINT[profile.avatarTint]} ${ringClass}`}>
        {profile.icon ? <AvatarImage src={profile.icon} alt="" /> : null}
        <AvatarFallback className={`${fallbackTextClass} bg-transparent font-semibold text-po-hi`}>
          {agentInitials(profile.displayName)}
        </AvatarFallback>
      </Avatar>
      {profile.activeState === 'running' ? (
        <Dot tone="green" size="md" pulse className="absolute right-0.5 bottom-0.5 ring-2 ring-po-panel" />
      ) : null}
      {profile.readOnlyReason ? (
        <span
          aria-label={t('profile.ui.readOnlyProfile', 'Read-only profile')}
          className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full border border-po-border-soft bg-po-panel text-po-dim"
        >
          <LockIcon aria-hidden className="size-2.5" />
        </span>
      ) : null}
    </span>
  );
}

export function SocialProfileLayout({
  switcher,
  notices,
  children,
}: {
  switcher?: ReactNode;
  notices?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="@container mx-auto flex w-full max-w-6xl flex-col gap-5 px-5 py-6">
      {notices}
      {switcher ? (
        <div className="grid min-w-0 items-start gap-6 @4xl:grid-cols-[minmax(15rem,17rem)_minmax(0,1fr)]">
          {switcher}
          <div className="@container min-w-0 flex flex-col gap-3">{children}</div>
        </div>
      ) : (
        <div className="@container min-w-0 flex flex-col gap-3">{children}</div>
      )}
    </div>
  );
}

export function AvatarStrip({
  profiles,
  workspaces = [],
  selectedName,
  defaultName,
  onSelect,
  onNew,
}: {
  workspaces?: WebPluginSlotProps['profileWorkspaces'];
  profiles: readonly SocialProfileItem[];
  selectedName?: string;
  defaultName?: string;
  onSelect: (name: string) => void;
  onNew?: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [limit, setLimit] = useState(20);
  const list = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const active = workspaces.find((w) => w.id === workspaceId);
  const members = active && new Set(active.profiles);
  const term = query.trim().toLowerCase();
  const matches = profiles.filter(
    (p) =>
      (!members || members.has(p.name)) &&
      (p.displayName.toLowerCase().includes(term) || p.name.toLowerCase().includes(term)),
  );
  const hasMore = matches.length > limit;
  useEffect(() => {
    if (!more.current || !list.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setLimit(limit + 20);
      },
      { root: list.current, rootMargin: '120px' },
    );
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [limit, hasMore, query, workspaceId]);
  const resetList = () => {
    setLimit(20);
    if (list.current) {
      list.current.scrollTop = 0;
      list.current.scrollLeft = 0;
    }
  };
  const search = t('profile.ui.searchByName', 'Search by name');
  const filter = t('profile.ui.filterWorkspace', 'Filter by workspace');
  return (
    <nav
      aria-label={t('profile.ui.switchProfile', 'Switch profile')}
      className="flex min-w-0 flex-col gap-2 @4xl:sticky @4xl:top-6 @4xl:max-h-[max(12rem,calc(100dvh-10rem))] @4xl:rounded-lg @4xl:border @4xl:border-po-border-soft @4xl:bg-po-panel @4xl:p-1.5"
    >
      <div className="flex shrink-0 items-center gap-2 @4xl:p-1.5">
        <div className="relative min-w-0 flex-1">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-po-dim"
          />
          <Input
            type="search"
            className="w-full pl-9"
            aria-label={search}
            placeholder={search}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              resetList();
            }}
          />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant={active ? 'primary' : 'outline'}
              size="icon-md"
              aria-label={active ? filter + ': ' + active.name : filter}
              className="shrink-0 data-[state=open]:bg-po-green data-[state=open]:text-po-deep"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
                className="size-4"
              >
                <path d="M3 4h18l-7 8v8l-4-2v-6Z" />
              </svg>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-72 w-48 overflow-y-auto">
            <DropdownMenuLabel>{t('profile.ui.workspaceLabel', 'Workspace')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={active?.id ?? ''}
              onValueChange={(id) => {
                setWorkspaceId(id);
                resetList();
              }}
            >
              <DropdownMenuRadioItem value="">{t('profile.ui.allWorkspaces', 'All workspaces')}</DropdownMenuRadioItem>
              {workspaces.map((w) => (
                <DropdownMenuRadioItem key={w.id} value={w.id}>
                  {w.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div
        ref={list}
        className="flex min-h-0 items-start gap-5 overflow-x-auto py-1 @4xl:flex-col @4xl:items-stretch @4xl:gap-0 @4xl:overflow-x-hidden @4xl:overflow-y-auto @4xl:overscroll-contain"
      >
        {!matches.length && (
          <p role="status" className="p-3 text-sm text-po-dim">
            {t('profile.ui.noMatches', 'No matching profiles')}
          </p>
        )}
        {matches.slice(0, limit).map((profile) => {
          const isSelected = profile.name === selectedName;
          return (
            <button
              key={profile.name}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelect(profile.name)}
              className="group flex shrink-0 flex-col items-center gap-1.5 rounded-lg px-1.5 py-1 text-center outline-none focus-visible:ring-2 focus-visible:ring-po-green @4xl:w-full @4xl:flex-row @4xl:items-center @4xl:gap-3 @4xl:px-2.5 @4xl:py-2 @4xl:text-left @4xl:transition-colors @4xl:hover:bg-po-deep/60 @4xl:aria-pressed:bg-po-deep"
            >
              <ProfileFace profile={profile} size="strip" selected={isSelected} />
              <span className="flex min-w-0 flex-col @4xl:flex-1">
                <span className="flex items-center justify-center gap-1.5 @4xl:justify-between">
                  <span
                    className={
                      isSelected
                        ? 'truncate text-sm font-semibold text-po-hi'
                        : 'truncate text-sm text-po-dim group-hover:text-po-hi'
                    }
                  >
                    {profile.displayName}
                  </span>
                  {profile.name === defaultName ? (
                    <Badge tone="green" className="hidden shrink-0 @4xl:inline-flex">
                      {t('profile.ui.default', 'Default')}
                    </Badge>
                  ) : null}
                </span>
                <span className="hidden truncate text-xs text-po-dim @4xl:block">{profile.role ?? profile.source}</span>
              </span>
            </button>
          );
        })}
        {hasMore && (
          <button
            type="button"
            ref={more}
            className="shrink-0 p-3 text-sm text-po-dim"
            onClick={() => setLimit(limit + 20)}
          >
            {t('profile.ui.moreProfiles', 'Load more profiles')}
          </button>
        )}
        {onNew ? (
          <button
            type="button"
            onClick={onNew}
            className="group flex shrink-0 flex-col items-center gap-1.5 rounded-lg px-1.5 py-1 text-center outline-none focus-visible:ring-2 focus-visible:ring-po-green @4xl:mt-1 @4xl:w-full @4xl:flex-row @4xl:items-center @4xl:gap-3 @4xl:rounded-md @4xl:border-t @4xl:border-po-border-soft @4xl:px-2.5 @4xl:pt-2.5 @4xl:pb-2 @4xl:text-left @4xl:transition-colors @4xl:hover:bg-po-deep/60"
          >
            <span className="flex size-12 shrink-0 items-center justify-center rounded-full border border-dashed border-po-border bg-po-panel text-po-dim transition-colors group-hover:border-po-green group-hover:text-po-green">
              <PlusIcon aria-hidden className="size-5" />
            </span>
            <span className="text-sm text-po-dim group-hover:text-po-hi @4xl:hidden">{t('profile.ui.new', 'New')}</span>
            <span className="hidden text-sm font-medium text-po-dim group-hover:text-po-hi @4xl:inline">
              {t('profile.ui.newProfile', 'New profile')}
            </span>
          </button>
        ) : null}
      </div>
    </nav>
  );
}

function ExpandableMarkdown({
  text,
  renderReference,
  className,
  collapsedClass = 'max-h-24',
  threshold = 200,
  maxLines = 3,
}: {
  text: string;
  renderReference?: ReferenceRenderer;
  className: string;
  collapsedClass?: 'max-h-24' | 'max-h-32';
  threshold?: number;
  maxLines?: number;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > threshold || text.split('\n').length > maxLines;

  useEffect(() => {
    setExpanded(false);
  }, [text]);

  if (!long) {
    return (
      <div className={`w-full min-w-0 ${className}`}>
        <Markdown text={text} renderReference={renderReference} />
      </div>
    );
  }

  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-1">
      <div
        className={
          expanded
            ? `w-full min-w-0 ${className}`
            : `relative w-full min-w-0 overflow-hidden ${collapsedClass} ${className}`
        }
      >
        <Markdown text={text} renderReference={renderReference} />
        {expanded ? null : (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-po-panel to-transparent"
          />
        )}
      </div>
      <button
        type="button"
        aria-expanded={expanded}
        className="text-sm font-medium text-po-green underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-po-green"
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? t('profile.ui.showLess', 'Show less') : t('profile.ui.showMore', 'Show more')}
      </button>
    </div>
  );
}

export interface ProfileHeroProps {
  profile: SocialProfileItem;
  isDefault: boolean;
  tab: SocialTab;
  onTabChange: (tab: SocialTab) => void;
  showScripts?: boolean;
  showOrganization?: boolean;
  onMessage?: () => void;
  messagePending?: boolean;
  onEdit?: () => void;
  onToggleDefault?: () => void;
  onDelete?: () => void;
  actionsDefaultOpen?: boolean;
  children?: ReactNode;
}

/** The profile's face, name, actions, tab bar and optional tab panels. */
export function ProfileHero({
  profile,
  isDefault,
  tab,
  onTabChange,
  showScripts,
  showOrganization,
  onMessage,
  messagePending = false,
  onEdit,
  onToggleDefault,
  onDelete,
  actionsDefaultOpen,
  children,
}: ProfileHeroProps) {
  const t = useT();
  const isReadOnly = Boolean(profile.readOnlyReason);
  const hasMeta = Boolean(profile.activeSummary || profile.nextCheckIn || profile.timezone);
  return (
    <Tabs value={tab} onValueChange={(value) => onTabChange(value as SocialTab)} className="flex flex-col gap-3">
      <Panel className="overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-4 p-5">
          <div className="flex min-w-[15rem] flex-1 items-start gap-4">
            <ProfileFace profile={profile} size="hero" />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold text-po-hi">{profile.displayName}</h1>
                <span className="font-mono text-sm text-po-dim">{socialHandle(profile.name)}</span>
                {isDefault ? <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge> : null}
                <Badge>{profile.source}</Badge>
              </div>
              {profile.bio ? (
                <ExpandableMarkdown text={profile.bio} className="break-words text-base leading-snug text-po-text" />
              ) : null}
              {hasMeta ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-sm text-po-dim">
                  {profile.activeSummary ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-po-hi">
                      <Dot tone="green" size="sm" pulse={profile.activeState === 'running'} />
                      {profile.activeSummary}
                    </span>
                  ) : null}
                  {profile.nextCheckIn ? (
                    <span className="inline-flex items-center gap-1.5">
                      <CalendarIcon aria-hidden className="size-3.5 text-po-dim" />
                      {profile.checkInInterval === 'daily'
                        ? t('profile.ui.checksInDaily', 'Checks in daily')
                        : profile.checkInInterval
                          ? t('profile.checkin.interval', 'Checks in every {interval}', {
                              interval: profile.checkInInterval,
                            })
                          : (profile.checkIn ?? t('profile.checkin.defaultFallback', 'Default fallback (1h)'))}{' '}
                      {t('profile.checkin.nextParenthetical', '(next {time})', { time: profile.nextCheckIn })}
                    </span>
                  ) : null}
                  {profile.timezone ? (
                    <span className="inline-flex items-center gap-1.5">
                      <GlobeIcon aria-hidden className="size-3.5 text-po-dim" />
                      {profile.timezone.split('/').pop()}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto">
            {onMessage ? (
              <Button
                variant="primary"
                size="sm"
                className="flex-1 sm:flex-none"
                loading={messagePending}
                loadingLabel={t('profile.ui.startingAChat', 'Starting a chat')}
                onClick={onMessage}
              >
                <MessageIcon aria-hidden className="size-4" />
                {t('profile.ui.startChat', 'Start chat')}
              </Button>
            ) : null}
            {!isReadOnly && onEdit ? (
              <Button variant="outline" size="sm" onClick={onEdit}>
                {t('profile.ui.editProfile', 'Edit profile')}
              </Button>
            ) : null}
            {onToggleDefault || (!isReadOnly && onDelete) ? (
              <DropdownMenu defaultOpen={actionsDefaultOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon-md"
                    aria-label={t('profile.ui.moreProfileActions', 'More profile actions')}
                  >
                    <KebabIcon aria-hidden className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {onToggleDefault ? (
                    <DropdownMenuItem onSelect={onToggleDefault}>
                      <CheckIcon aria-hidden className="size-4" />
                      {isDefault
                        ? t('profile.ui.clearDefault', 'Clear default')
                        : t('profile.ui.setAsDefault', 'Set as default')}
                    </DropdownMenuItem>
                  ) : null}
                  {!isReadOnly && onDelete ? (
                    <>
                      {onToggleDefault ? <DropdownMenuSeparator /> : null}
                      <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                        <TrashIcon aria-hidden className="size-4" />
                        {t('profile.ui.deleteProfile', 'Delete profile')}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>

        {profile.readOnlyReason ? (
          <div className="flex items-center gap-2 border-t border-po-border-soft bg-po-deep/60 px-5 py-2.5 text-sm text-po-dim">
            <LockIcon aria-hidden className="size-3.5 shrink-0" />
            <p className="min-w-0">{profile.readOnlyReason}</p>
          </div>
        ) : null}

        <div className="border-t border-po-border-soft">
          <TabsList className="flex-wrap justify-start gap-0 px-2 sm:gap-x-6 sm:px-5">
            <TabsTrigger value="about" className={TAB_TRIGGER}>
              {t('profile.ui.about', 'About')}
            </TabsTrigger>
            <TabsTrigger value="checkins" className={TAB_TRIGGER}>
              {t('profile.ui.checkIns', 'Check-ins')}
            </TabsTrigger>
            <TabsTrigger value="memory" className={TAB_TRIGGER}>
              {t('profile.ui.memory', 'Memory')}
            </TabsTrigger>
            {showScripts ? (
              <TabsTrigger value="scripts" className={TAB_TRIGGER}>
                {t('profile.scripts.tab', 'Scripts')}
              </TabsTrigger>
            ) : null}
            {showOrganization ? (
              <TabsTrigger value="organization" className={TAB_TRIGGER}>
                {t('profile.org.tab', 'Organization')}
              </TabsTrigger>
            ) : null}
          </TabsList>
        </div>
      </Panel>
      {children}
    </Tabs>
  );
}

function AboutSection({
  title,
  file,
  count,
  grouped,
  children,
}: {
  title: string;
  file?: string;
  count?: number;
  /** A labelled row in the shared card, used while the profile has no objectives or routines. */
  grouped: boolean;
  children: ReactNode;
}) {
  const fileName = file ? <span className="font-mono text-sm text-po-dim">{file}</span> : null;
  if (grouped) {
    return (
      <section className="grid grid-cols-1 gap-x-4 gap-y-2 py-4 @md:grid-cols-[10rem_minmax(0,1fr)]">
        <h3 className="text-sm font-medium text-po-dim">{title}</h3>
        <div className="flex min-w-0 flex-col gap-1">
          {fileName}
          {children}
        </div>
      </section>
    );
  }
  return (
    <Panel className="@container overflow-hidden">
      <PanelHeader className="gap-2.5 border-b border-po-border-soft px-4 py-3">
        <h3 className="text-base font-semibold text-po-hi">{title}</h3>
        {fileName}
        {count ? <span className="text-sm text-po-dim">{count}</span> : null}
      </PanelHeader>
      <div className="min-w-0 px-4 py-3">{children}</div>
    </Panel>
  );
}

function ObjectiveList({ objectives }: { objectives: NonNullable<SocialProfileItem['objectives']> }) {
  const t = useT();
  const locale = useLocale();
  return (
    <ul className="divide-y divide-po-border-soft">
      {objectives.map((objective) => {
        const { amount, when } = objectiveTarget(objective, locale, t);
        return (
          <li key={objective.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
              <h4 className="min-w-0 break-words text-base font-semibold text-po-hi">{objective.measure}</h4>
              <p className="flex flex-wrap items-baseline gap-x-3 text-sm">
                <span className="font-semibold text-po-hi">{amount}</span>
                <span className="text-po-dim">{when}</span>
              </p>
            </div>
            <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <dt className="text-po-dim">{t('profile.ui.doneWhen', 'Done when')}</dt>
              <dd className="break-words text-po-hi">{objective.doneCondition}</dd>
              <dt className="text-po-dim">{t('profile.ui.evidence', 'Evidence')}</dt>
              <dd className="break-words text-po-hi">{objective.requiredEvidence}</dd>
            </dl>
          </li>
        );
      })}
    </ul>
  );
}

function KpiTargets({ kpis }: { kpis: NonNullable<NonNullable<SocialProfileItem['routines']>[number]['kpis']> }) {
  const t = useT();
  // One shared zone reads once under the list; mixed zones stay beside the target each one applies to.
  const sharedZone = kpis.every((kpi) => kpi.timezone === kpis[0]?.timezone) ? kpis[0]?.timezone : undefined;
  return (
    <div className="min-w-0 @lg:border-l @lg:border-po-border-soft @lg:pl-4">
      <h5 className="font-medium text-po-dim">{t('profile.ui.kpiTargets', 'KPI targets')}</h5>
      <dl className="divide-y divide-po-border-soft">
        {kpis.map((kpi) => (
          <div key={kpi.id} className="flex items-baseline justify-between gap-x-4 py-1">
            <dt className="min-w-0 break-words">{kpi.action}</dt>
            <dd className="shrink-0 text-right tabular-nums">
              {t('profile.routine.dailyTarget', '{target} daily', { target: kpi.target })}
              {sharedZone ? null : <span className="block text-po-dim">{kpi.timezone}</span>}
            </dd>
          </div>
        ))}
      </dl>
      {sharedZone ? <p className="border-t border-po-border-soft pt-1 text-po-dim">{sharedZone}</p> : null}
    </div>
  );
}

function RoutineList({ routines }: { routines: NonNullable<SocialProfileItem['routines']> }) {
  const t = useT();
  return (
    <ul className="divide-y divide-po-border-soft">
      {routines.map((routine) => (
        <li key={routine.id} className="flex flex-col gap-2 py-3 first:pt-0">
          <h4 className="break-words text-base font-semibold text-po-hi">{routine.objective}</h4>
          <div className="grid grid-cols-1 gap-x-4 gap-y-3 text-sm text-po-hi @lg:grid-cols-2">
            <div className="min-w-0">
              <h5 className="font-medium text-po-dim">{t('profile.ui.checklist', 'Checklist')}</h5>
              <ul className="mt-1 list-disc space-y-1 break-words pl-5">
                {routine.checks.map((check) => (
                  <li key={check}>{check}</li>
                ))}
              </ul>
            </div>
            {routine.kpis?.length ? <KpiTargets kpis={routine.kpis} /> : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

const PLAYBOOK_SCHEME = 'playbook:';

export function AboutPanel({
  profile,
  onOpenPlaybook,
}: {
  profile: SocialProfileItem;
  onEdit?: () => void;
  /** Opens the shared playbook an `@playbook:<reference>` names. Absent, the reference stays plain text. */
  onOpenPlaybook?: (reference: string) => void;
}) {
  const t = useT();
  const renderPlaybook: ReferenceRenderer | undefined =
    onOpenPlaybook &&
    ((value) => {
      if (!value.startsWith(PLAYBOOK_SCHEME)) return undefined;
      const reference = value.slice(PLAYBOOK_SCHEME.length);
      return (
        <ReferenceChip
          icon={<FileIcon aria-hidden />}
          label={reference}
          reference={`@${value}`}
          accessibleLabel={t('profile.playbook.open', 'Open playbook {name}', { name: reference })}
          onOpen={() => onOpenPlaybook(reference)}
        />
      );
    });
  const [advancedOpen, setAdvancedOpen] = useState(
    Boolean(profile.preset || profile.domains?.length || profile.voice || profile.timezone || profile.envKeys?.length),
  );
  const facts = profileFacts(profile, t).filter(([, value]) => value !== undefined);
  const styleText = profile.persona?.map((entry) => entry.text).join('\n\n');
  const grouped = !profile.objectives?.length && !profile.routines?.length;
  const sections = (
    <>
      <AboutSection
        title={t('profile.ui.objectives', 'Objectives')}
        count={profile.objectives?.length}
        grouped={grouped}
      >
        {profile.objectives?.length ? (
          <ObjectiveList objectives={profile.objectives} />
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<TargetIcon />}
            title={t('profile.ui.noObjectives', 'No objectives set')}
            description={t(
              'profile.ui.noObjectivesHelp',
              "Add objectives to this profile's file to show what it is measured on.",
            )}
          />
        )}
      </AboutSection>
      <AboutSection title={t('profile.ui.routines', 'Routines')} count={profile.routines?.length} grouped={grouped}>
        {profile.routines?.length ? (
          <>
            <RoutineList routines={profile.routines} />
            <p className="text-sm text-po-dim">
              {t('profile.ui.routineHelp', 'Ask Po in Help to set up or change routines.')}
            </p>
          </>
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<TaskIcon />}
            title={t('profile.ui.noRoutineAddedYet', 'No routine added yet.')}
            description={t('profile.ui.routineHelp', 'Ask Po in Help to set up or change routines.')}
          />
        )}
      </AboutSection>
      <AboutSection
        title={t('profile.ui.playbook', 'Playbook')}
        file={profile.playbook ? 'AGENTS.md' : undefined}
        grouped={grouped}
      >
        {profile.playbook ? (
          <ExpandableMarkdown
            text={profile.playbook}
            renderReference={renderPlaybook}
            className="break-words text-base leading-relaxed text-po-hi"
            collapsedClass="max-h-32"
            threshold={280}
            maxLines={4}
          />
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<FileIcon />}
            title={t('profile.ui.noPlaybook', 'No playbook instructions yet.')}
            description={t(
              'profile.ui.noPlaybookHelp',
              'Add an AGENTS.md file next to this profile to give it instructions.',
            )}
          />
        )}
      </AboutSection>
      <AboutSection
        title={t('profile.ui.stylePersonality', 'Style & personality')}
        file={styleText ? profile.persona?.map(({ file }) => file).join(', ') : undefined}
        grouped={grouped}
      >
        {styleText ? (
          <ExpandableMarkdown
            text={styleText}
            className="break-words text-base leading-relaxed text-po-hi"
            collapsedClass="max-h-32"
            threshold={280}
            maxLines={4}
          />
        ) : (
          <p className="text-base leading-relaxed text-po-hi">
            {t('profile.ui.usesYourStandardPoStyle', 'Uses your standard Po style.')}
          </p>
        )}
      </AboutSection>
    </>
  );
  return (
    <div className="flex flex-col gap-3">
      {grouped ? (
        <Panel className="@container overflow-hidden">
          <div className="divide-y divide-po-border-soft px-4">{sections}</div>
        </Panel>
      ) : (
        sections
      )}
      {facts.length > 0 ? (
        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <Panel className="overflow-hidden">
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-po-deep/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-po-green"
              >
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <span className="text-sm font-semibold text-po-hi">
                    {t('profile.ui.advancedSetup', 'Advanced setup')}
                  </span>
                  <span className="truncate text-sm text-po-dim">{advancedSummary(profile, t)}</span>
                </div>
                {advancedOpen ? (
                  <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                )}
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <dl className="divide-y divide-po-border-soft border-t border-po-border-soft">
                {facts.map(([label, value]) => (
                  <div
                    key={label}
                    className="grid grid-cols-1 gap-x-4 gap-y-0.5 px-4 py-2.5 text-sm @md:grid-cols-[10rem_minmax(0,1fr)] @md:items-center"
                  >
                    <dt className="text-po-dim">{label}</dt>
                    <dd className="min-w-0 break-words text-po-hi">
                      {label === t('profile.fact.checkins', 'Check-ins') ? (
                        <Badge tone="magenta">{value}</Badge>
                      ) : (
                        value
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </CollapsibleContent>
          </Panel>
        </Collapsible>
      ) : null}
    </div>
  );
}

export function CheckInsPanel({
  profile,
  initialDirty = false,
  onSave,
  onOpenChat,
}: {
  profile: SocialProfileItem;
  initialDirty?: boolean;
  /** Absent in a mockup: Save then only marks the form saved. */
  onSave?: (values: CheckInValues) => SaveResult;
  onOpenChat?: () => void;
}) {
  const t = useT();
  const readOnly = Boolean(profile.readOnlyReason);
  const [enabled, setEnabled] = useState(profile.checkInEnabled);
  const [interval, setInterval] = useState<CheckInIntervalId>(profile.checkInInterval ?? DEFAULT_CHECK_IN_INTERVAL);
  const [prompt, setPrompt] = useState(
    profile.checkInPrompt ?? t('profile.ui.checkInOnOpenWork', 'Check in on open work'),
  );
  const [dirty, setDirty] = useState(initialDirty);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const changed = () => {
    setDirty(true);
    setSavedNotice(false);
    setError(undefined);
  };
  const save = async () => {
    setSaving(true);
    const failure = onSave ? await onSave({ enabled, interval, prompt: prompt.trim() }) : undefined;
    setSaving(false);
    if (failure) {
      setError(failure);
      return;
    }
    setDirty(false);
    setSavedNotice(true);
  };

  return (
    <div className="flex flex-col gap-3">
      {profile.activeSummary ? (
        <Panel className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5 text-sm">
            <Dot
              tone={profile.activeState === 'running' ? 'green' : 'neutral'}
              size="md"
              pulse={profile.activeState === 'running'}
            />
            <span className="font-medium text-po-hi">{profile.activeSummary}</span>
          </div>
          {onOpenChat ? (
            <Button variant="outline" size="sm" onClick={onOpenChat}>
              {t('profile.ui.openChat', 'Open chat')}
            </Button>
          ) : null}
        </Panel>
      ) : null}

      <Panel className="flex flex-col gap-4 p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-base font-semibold text-po-hi">
              {t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
            </h3>
            <p className="text-sm text-po-dim">
              {enabled
                ? t('profile.ui.wakesUpOnScheduleToReviewOpenWork', 'Wakes up on schedule to review open work.')
                : t(
                    'profile.ui.defaultFallbackCheckIn',
                    'Use fallback period (1h) in assistant sessions unless standing routines cover the day.',
                  )}
            </p>
          </div>
          <Switch
            aria-label={t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
            checked={enabled}
            disabled={readOnly}
            onCheckedChange={(next) => {
              setEnabled(next);
              changed();
            }}
          />
        </div>

        {enabled ? (
          <>
            <div className="flex flex-col gap-2">
              <Label>{t('profile.ui.howOften', 'How often')}</Label>
              <div className="flex flex-wrap gap-2">
                {CHECK_IN_OPTIONS.map((option) => {
                  const active = interval === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      disabled={readOnly}
                      aria-pressed={active}
                      onClick={() => {
                        setInterval(option.id);
                        changed();
                      }}
                      className={
                        active
                          ? 'rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-2 text-sm font-semibold text-po-magenta transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green disabled:opacity-50'
                          : 'rounded-md border border-po-border-soft bg-po-panel px-3 py-2 text-sm font-medium text-po-dim transition-colors hover:border-po-border hover:text-po-hi focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green disabled:opacity-50'
                      }
                    >
                      {checkInIntervalLabel(option.id, t)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="checkin-prompt">{t('profile.ui.whatToCheck', 'What to check')}</Label>
              <Input
                id="checkin-prompt"
                value={prompt}
                disabled={readOnly}
                placeholder={t('profile.ui.checkInOnOpenWork', 'Check in on open work')}
                onChange={(event) => {
                  setPrompt(event.target.value);
                  changed();
                }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-po-border-soft pt-3">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-2.5 py-1 text-sm font-medium text-po-magenta">
                <CalendarIcon aria-hidden className="size-3.5" />
                {t('profile.checkin.next', 'Next check-in: {time}', {
                  time: profile.nextCheckIn ?? t('profile.checkin.afterChat', 'after the next chat'),
                })}
              </span>
              {!readOnly ? (
                <div className="flex items-center gap-2">
                  {error ? <span className="text-sm text-po-red">{error}</span> : null}
                  {savedNotice ? <span className="text-sm text-po-green">{t('profile.ui.saved', 'Saved')}</span> : null}
                  <Button
                    variant={dirty ? 'primary' : 'outline'}
                    size="sm"
                    disabled={!dirty}
                    loading={saving}
                    loadingLabel={t('profile.ui.savingCheckIns', 'Saving check-ins')}
                    onClick={() => void save()}
                  >
                    {t('profile.ui.save', 'Save')}
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        ) : !readOnly && dirty ? (
          <div className="flex items-center justify-end gap-2 border-t border-po-border-soft pt-3">
            {error ? <span className="text-sm text-po-red">{error}</span> : null}
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              loadingLabel={t('profile.ui.savingCheckIns', 'Saving check-ins')}
              onClick={() => void save()}
            >
              {t('profile.ui.save', 'Save')}
            </Button>
          </div>
        ) : null}
        {readOnly ? (
          <div className="flex items-center gap-2 border-t border-po-border-soft pt-3 text-sm text-po-dim">
            <LockIcon aria-hidden className="size-3.5 shrink-0" />
            <p className="min-w-0">{profile.readOnlyReason}</p>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

export function MemoryPanel({
  profile,
  items,
  onRemember,
  onForget,
  error,
  loading = false,
  onRetry,
  initialEditingId,
  initialConfirmId,
  initialForgettingId,
}: {
  profile: Pick<SocialProfileItem, 'displayName'>;
  items: readonly SocialMemoryItem[];
  /** Saves a new note, or replaces `editingId`. */
  onRemember: (text: string, editingId?: string) => SaveResult;
  onForget: (id: string) => SaveResult;
  /** The list could not be loaded; the list and search are hidden so it never reads as empty. */
  error?: string;
  loading?: boolean;
  onRetry?: () => void;
  initialEditingId?: string;
  initialConfirmId?: string;
  initialForgettingId?: string;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() =>
    initialEditingId ? (items.find((item) => item.id === initialEditingId)?.text ?? '') : '',
  );
  const [editingId, setEditingId] = useState<string | undefined>(initialEditingId);
  const [query, setQuery] = useState('');
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [confirmId, setConfirmId] = useState<string | undefined>(initialConfirmId ?? initialForgettingId);
  const [forgettingId, setForgettingId] = useState<string | undefined>(initialForgettingId);
  const [removedIds, setRemovedIds] = useState<readonly string[]>([]);

  const composerRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cancelConfirmRef = useRef<HTMLButtonElement>(null);
  const menuButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const forgettingRef = useRef(Boolean(initialForgettingId));
  const pendingFocusRef = useRef<{ type: 'menu'; id: string } | { type: 'search' } | { type: 'composer' } | null>(null);

  useEffect(() => {
    setRemovedIds((current) => {
      const next = current.filter((id) => items.some((item) => item.id === id));
      return next.length === current.length ? current : next;
    });
  }, [items]);

  useEffect(() => {
    if (confirmId && !forgettingId) {
      cancelConfirmRef.current?.focus();
    }
  }, [confirmId, forgettingId]);

  const visibleItems = items.filter((item) => !removedIds.includes(item.id));
  const filtered = visibleItems.filter((item) => item.text.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    if (target.type === 'menu') {
      menuButtonRefs.current[target.id]?.focus();
    } else if (target.type === 'search') {
      searchRef.current?.focus();
    } else {
      composerRef.current?.focus();
    }
  });

  const cancelEdit = () => {
    setDraft('');
    setEditingId(undefined);
    setFailure(undefined);
  };

  const remember = async () => {
    const trimmed = draft.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    const problem = await onRemember(trimmed, editingId);
    setSaving(false);
    setFailure(problem);
    if (problem) return;
    setDraft('');
    setEditingId(undefined);
  };

  const cancelConfirm = (id: string) => {
    if (forgettingRef.current || forgettingId) return;
    pendingFocusRef.current = { type: 'menu', id };
    setConfirmId(undefined);
  };

  const confirmForget = async (id: string) => {
    if (forgettingRef.current || forgettingId) return;
    forgettingRef.current = true;
    const index = filtered.findIndex((entry) => entry.id === id);
    const nextItem = filtered[index + 1] ?? filtered[index - 1];
    setForgettingId(id);
    setFailure(undefined);
    const problem = await onForget(id);
    forgettingRef.current = false;
    setForgettingId(undefined);
    if (problem) {
      setFailure(problem);
      pendingFocusRef.current = { type: 'menu', id };
      setConfirmId(undefined);
      return;
    }
    pendingFocusRef.current = nextItem
      ? { type: 'menu', id: nextItem.id }
      : searchRef.current
        ? { type: 'search' }
        : { type: 'composer' };
    setRemovedIds((current) => (current.includes(id) ? current : [...current, id]));
    setConfirmId(undefined);
    if (editingId === id) {
      setDraft('');
      setEditingId(undefined);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {editingId ? (
        <p className="px-1 text-sm font-medium text-po-hi">{t('profile.memory.editing', 'Editing memory')}</p>
      ) : null}
      <Panel className={editingId ? 'flex items-center gap-2 border-po-green p-2.5' : 'flex items-center gap-2 p-2.5'}>
        <Input
          ref={composerRef}
          aria-label={t('profile.memory.tell', 'Tell {name} something to remember', { name: profile.displayName })}
          value={draft}
          placeholder={t('profile.memory.tellPlaceholder', 'Tell {name} something to remember...', {
            name: profile.displayName,
          })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void remember();
            } else if (event.key === 'Escape' && editingId) {
              event.preventDefault();
              cancelEdit();
            }
          }}
          className="w-full flex-1 border-0 bg-transparent shadow-none focus-visible:ring-0"
        />
        {editingId ? (
          <Button variant="ghost" size="sm" onClick={cancelEdit}>
            {t('profile.ui.cancel', 'Cancel')}
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          disabled={!draft.trim()}
          loading={saving}
          loadingLabel={t('profile.ui.savingMemory', 'Saving memory')}
          onClick={() => void remember()}
        >
          {editingId ? t('profile.ui.save', 'Save') : t('profile.ui.remember', 'Remember')}
        </Button>
      </Panel>
      {failure ? <p className="px-1 text-sm text-po-red">{failure}</p> : null}

      {error ? (
        <EmptyState
          tone="error"
          title={t('profile.ui.couldnTLoadMemories', "Couldn't load memories")}
          description={error}
          action={onRetry ? { label: t('profile.ui.retry', 'Retry'), onAction: onRetry } : undefined}
        />
      ) : loading ? (
        <LoadingState size="compact" label={t('profile.ui.loadingMemories', 'Loading memories…')} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-po-hi">{t('profile.memory.saved', 'Saved memories')}</h3>
            <div className="relative w-full max-w-xs">
              <SearchIcon
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-po-dim"
              />
              <Input
                ref={searchRef}
                aria-label={t('profile.ui.searchMemories', 'Search memories')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={
                  visibleItems.length === 1
                    ? t('profile.memory.searchOne', 'Search {count} memory...', { count: visibleItems.length })
                    : t('profile.memory.searchMany', 'Search {count} memories...', { count: visibleItems.length })
                }
                className="w-full pl-9"
              />
            </div>
          </div>

          {filtered.length ? (
            <div className="flex flex-col gap-2.5">
              {filtered.map((item) => {
                const isConfirming = confirmId === item.id;
                const isForgetting = forgettingId === item.id;
                return (
                  <Panel key={item.id} className="flex items-start justify-between gap-3 px-4 py-3.5">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <p className="text-base leading-snug text-po-hi">{item.text}</p>
                      <p className="text-sm text-po-dim">
                        {item.origin === 'user'
                          ? t('profile.ui.addedByYou', 'Added by you')
                          : t('profile.ui.learned', 'Learned')}{' '}
                        · {item.age}
                      </p>
                    </div>
                    {isConfirming ? (
                      <div
                        className="flex shrink-0 flex-wrap items-center gap-2"
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.preventDefault();
                            cancelConfirm(item.id);
                          }
                        }}
                      >
                        <span className="text-sm text-po-hi">
                          {t('profile.ui.forgetThisMemory', 'Forget this memory?')}
                        </span>
                        <Button
                          ref={cancelConfirmRef}
                          variant="ghost"
                          size="sm"
                          disabled={Boolean(forgettingId)}
                          onClick={() => cancelConfirm(item.id)}
                        >
                          {t('profile.ui.cancel', 'Cancel')}
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={Boolean(forgettingId)}
                          loading={isForgetting}
                          loadingLabel={t('profile.ui.forgettingMemory', 'Forgetting memory')}
                          onClick={() => void confirmForget(item.id)}
                        >
                          {t('profile.ui.forget', 'Forget')}
                        </Button>
                      </div>
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            ref={(node) => {
                              menuButtonRefs.current[item.id] = node;
                            }}
                            variant="ghost"
                            size="icon"
                            aria-label={t('profile.ui.memoryActions', 'Memory actions')}
                          >
                            <KebabIcon aria-hidden className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onSelect={() => {
                              setDraft(item.text);
                              setEditingId(item.id);
                            }}
                          >
                            <EditIcon aria-hidden className="size-4" />
                            {t('profile.ui.edit', 'Edit')}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={Boolean(forgettingId)}
                            onSelect={() => {
                              if (forgettingId) return;
                              setConfirmId(item.id);
                              setFailure(undefined);
                            }}
                          >
                            <TrashIcon aria-hidden className="size-4" />
                            {t('profile.ui.forget', 'Forget')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </Panel>
                );
              })}
            </div>
          ) : (
            <EmptyState
              icon={query ? <SearchIcon /> : <LightbulbIcon />}
              title={
                query
                  ? t('profile.ui.noMatchingMemories', 'No matching memories')
                  : t('profile.ui.nothingSavedYet', 'Nothing saved yet')
              }
              description={
                query
                  ? t('profile.ui.tryAShorterSearchTerm', 'Try a shorter search term.')
                  : t('profile.memory.help', 'Notes you add above help {name} keep track of how you like to work.', {
                      name: profile.displayName,
                    })
              }
              secondaryAction={
                query ? { label: t('profile.ui.clearSearch', 'Clear search'), onAction: () => setQuery('') } : undefined
              }
            />
          )}
        </>
      )}
    </div>
  );
}

export function EditProfileCard({
  profile,
  showConflict = false,
  error,
  onCancel,
  onSave,
  onReload,
  onChangePhoto,
}: {
  profile: SocialProfileItem;
  showConflict?: boolean;
  error?: string;
  onCancel?: () => void;
  onSave?: (values: EditProfileValues) => SaveResult;
  onReload?: () => void;
  /** Absent where the host cannot change a profile's photo; the face then shows alone. */
  onChangePhoto?: () => void;
}) {
  const t = useT();
  const [values, setValues] = useState(() => editProfileValues(profile));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const locked = profile.lockedFields;
  const lockHint = (key: keyof EditProfileValues) => {
    const info = locked?.[key];
    if (!info) return undefined;
    return info.reason === 'shortened' && info.file
      ? t('profile.ui.previewShortened', 'Preview shortened. Edit {file} directly to change it.', {
          file: info.file,
        })
      : t('profile.ui.fieldLocked', "This part of the profile can't be edited here.");
  };
  const set = (key: keyof EditProfileValues) => (value: string) => {
    if (locked?.[key]) return;
    setFailure(undefined);
    setValues((current) => ({ ...current, [key]: value }));
  };
  const save = async () => {
    if (!onSave) return;
    setSaving(true);
    setFailure(await onSave(values));
    setSaving(false);
  };

  return (
    <Panel className="flex flex-col divide-y divide-po-border-soft overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('profile.ui.editProfile', 'Edit profile')}</h2>
        <span className="font-mono text-sm text-po-dim">{socialHandle(profile.name)}</span>
      </div>

      <div className="flex flex-col gap-4 p-5">
        {showConflict ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm text-po-hi">
            <AlertIcon aria-hidden className="size-4 shrink-0 text-po-yellow" />
            <p className="min-w-0 flex-1">
              <span className="font-semibold">{t('profile.ui.fileChangedElsewhere', 'File changed elsewhere.')}</span>
              {t(
                'profile.ui.yourDraftIsStillHereReloadLatestBeforeSaving',
                'Your draft is still here. Reload latest before saving.',
              )}
            </p>
            <Button variant="outline" size="sm" className="bg-po-panel" onClick={onReload}>
              {t('profile.ui.reloadLatest', 'Reload latest')}
            </Button>
          </div>
        ) : null}

        <div className="flex items-center gap-4">
          <ProfileFace profile={{ ...profile, displayName: values.displayName || profile.displayName }} size="strip" />
          {onChangePhoto ? (
            <div className="flex flex-col items-start gap-0.5">
              <Button variant="link" size="sm" className="h-auto px-0 text-po-green" onClick={onChangePhoto}>
                {t('profile.ui.changePhoto', 'Change photo')}
              </Button>
              <span className="text-xs text-po-dim">
                {t('profile.ui.pngOrJpgStoredLocallyOnThisComputer', 'PNG or JPG, stored locally on this computer.')}
              </span>
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="edit-name">{t('profile.ui.name', 'Name')}</Label>
          <Input
            id="edit-name"
            maxLength={80}
            readOnly={Boolean(locked?.displayName)}
            className={locked?.displayName ? 'bg-po-deep/40 text-po-dim' : undefined}
            value={values.displayName}
            onChange={(event) => set('displayName')(event.target.value)}
          />
          {lockHint('displayName') ? <p className="text-xs text-po-dim">{lockHint('displayName')}</p> : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="edit-bio">{t('profile.ui.shortBio', 'Short bio')}</Label>
          <Input
            id="edit-bio"
            maxLength={PROFILE_BIO_MAX_CHARS}
            readOnly={Boolean(locked?.bio)}
            className={locked?.bio ? 'bg-po-deep/40 text-po-dim' : undefined}
            value={values.bio}
            onChange={(event) => set('bio')(event.target.value)}
          />
          {lockHint('bio') ? <p className="text-xs text-po-dim">{lockHint('bio')}</p> : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="edit-style">{t('profile.ui.stylePersonality', 'Style & personality')}</Label>
          <Textarea
            id="edit-style"
            rows={8}
            readOnly={Boolean(locked?.style)}
            className={locked?.style ? 'resize-y bg-po-deep/40 text-po-dim' : 'resize-y'}
            value={values.style}
            onChange={(event) => set('style')(event.target.value)}
          />
          {lockHint('style') ? <p className="text-xs text-po-dim">{lockHint('style')}</p> : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="edit-routine">{t('profile.ui.playbook', 'Playbook')}</Label>
          <Textarea
            id="edit-routine"
            rows={5}
            readOnly={Boolean(locked?.routine)}
            className={locked?.routine ? 'resize-y bg-po-deep/40 text-po-dim' : 'resize-y'}
            value={values.routine}
            onChange={(event) => set('routine')(event.target.value)}
          />
          {lockHint('routine') ? <p className="text-xs text-po-dim">{lockHint('routine')}</p> : null}
        </div>

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between rounded-md border border-po-border-soft bg-po-bg/50 px-3.5 py-2.5 text-left text-sm font-medium text-po-hi transition-colors hover:bg-po-deep/40"
            >
              <span>{t('profile.ui.voiceAdvanced', 'Voice & advanced')}</span>
              {advancedOpen ? (
                <ChevronDownIcon aria-hidden className="size-4 text-po-dim" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-4 text-po-dim" />
              )}
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="edit-voice">{t('profile.ui.voice', 'Voice')}</Label>
                <Input
                  id="edit-voice"
                  readOnly={Boolean(locked?.voice)}
                  className={locked?.voice ? 'bg-po-deep/40 text-po-dim' : undefined}
                  value={values.voice}
                  placeholder={t('profile.ui.systemDefault', 'System default')}
                  onChange={(event) => set('voice')(event.target.value)}
                />
                {lockHint('voice') ? <p className="text-xs text-po-dim">{lockHint('voice')}</p> : null}
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="edit-rate">{t('profile.ui.rate80To500', 'Rate (80 to 500)')}</Label>
                <Input
                  id="edit-rate"
                  type="number"
                  readOnly={Boolean(locked?.voiceRate)}
                  className={locked?.voiceRate ? 'bg-po-deep/40 text-po-dim' : undefined}
                  value={values.voiceRate}
                  placeholder="175"
                  onChange={(event) => set('voiceRate')(event.target.value)}
                />
                {lockHint('voiceRate') ? <p className="text-xs text-po-dim">{lockHint('voiceRate')}</p> : null}
              </div>
              <div className="flex flex-col gap-1 sm:col-span-2">
                <Label htmlFor="edit-domains">{t('profile.ui.startingDomains', 'Starting domains')}</Label>
                <Input
                  id="edit-domains"
                  readOnly={Boolean(locked?.domains)}
                  className={locked?.domains ? 'bg-po-deep/40 text-po-dim' : undefined}
                  value={values.domains}
                  // no-untranslated-jsx: ignore - Example domain identifiers are technical input values.
                  placeholder="development, docs"
                  onChange={(event) => set('domains')(event.target.value)}
                />
                {lockHint('domains') ? <p className="text-xs text-po-dim">{lockHint('domains')}</p> : null}
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
        {failure || error ? <p className="text-sm text-po-red">{failure ?? error}</p> : null}
      </div>

      <div className="flex items-center justify-end gap-2 px-5 py-3.5">
        <Button variant="outline" onClick={onCancel}>
          {t('profile.ui.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          disabled={showConflict || !values.displayName.trim()}
          loading={saving}
          loadingLabel={t('profile.ui.savingProfile', 'Saving profile')}
          onClick={() => void save()}
        >
          {t('profile.ui.saveChanges', 'Save changes')}
        </Button>
      </div>
    </Panel>
  );
}

export function NewProfileCard({
  initialName = '',
  onCancel,
  onCreate,
}: {
  initialName?: string;
  onCancel?: () => void;
  onCreate?: (values: NewProfileValues) => SaveResult;
}) {
  const t = useT();
  const [name, setName] = useState(initialName);
  const [preset, setPreset] = useState<string>('focused');
  const [routine, setRoutine] = useState('');
  const [checkIn, setCheckIn] = useState<CheckInIntervalId>();
  const [setupOpen, setSetupOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<string>();
  const handle = deriveProfileHandle(name);
  const create = async () => {
    if (!onCreate) return;
    setCreating(true);
    setFailure(await onCreate({ displayName: name.trim(), alias: handle, preset, routine: routine.trim(), checkIn }));
    setCreating(false);
  };

  return (
    <Panel className="flex flex-col divide-y divide-po-border-soft overflow-hidden">
      <div className="flex items-center justify-between px-5 py-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('profile.ui.newProfile', 'New profile')}</h2>
        <span className="text-sm text-po-dim">{t('profile.ui.savedOnThisComputer', 'Saved on this computer')}</span>
      </div>

      <div className="flex flex-col gap-4 p-5">
        <div className="flex items-center gap-4">
          <ProfileFace
            profile={{ displayName: name || t('profile.ui.new', 'New'), avatarTint: 'teal', readOnlyReason: undefined }}
            size="strip"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Label htmlFor="new-name">{t('profile.ui.name', 'Name')}</Label>
            <Input
              id="new-name"
              maxLength={80}
              value={name}
              // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
              placeholder="Nova"
              onChange={(event) => {
                setFailure(undefined);
                setName(event.target.value);
              }}
            />
            <span className="font-mono text-xs text-po-dim">@{handle}</span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <Label>{t('profile.ui.vibe', 'Vibe')}</Label>
          <div className="grid grid-cols-2 gap-2.5">
            {PERSONA_PRESETS.map((item) => {
              const active = preset === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPreset(item.id)}
                  className={
                    active
                      ? 'flex flex-col items-start gap-1 rounded-lg border border-po-green bg-po-tint-green p-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green'
                      : 'flex flex-col items-start gap-1 rounded-lg border border-po-border-soft bg-po-panel p-3 text-left transition-colors hover:border-po-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green'
                  }
                >
                  <span className="flex items-center gap-2 text-sm font-semibold text-po-hi">
                    {VIBE_ICON[item.id] ?? <LightbulbIcon aria-hidden className="size-4 text-po-green" />}
                    {personaPresetCopy(item.id, t)?.label ?? item.label}
                  </span>
                  <span className="text-xs leading-snug text-po-dim">
                    {personaPresetCopy(item.id, t)?.description ?? item.description}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <Collapsible open={setupOpen} onOpenChange={setSetupOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between rounded-md border border-po-border-soft bg-po-bg/50 px-3.5 py-2.5 text-left text-sm font-medium text-po-hi transition-colors hover:bg-po-deep/40"
            >
              <span>{t('profile.ui.setUpPlaybookCheckIns', 'Set up playbook & check-ins')}</span>
              {setupOpen ? (
                <ChevronDownIcon aria-hidden className="size-4 text-po-dim" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-4 text-po-dim" />
              )}
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-3 flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="new-routine">{t('profile.ui.playbookOptional', 'Playbook (optional)')}</Label>
                <Textarea
                  id="new-routine"
                  rows={2}
                  value={routine}
                  placeholder={t('profile.ui.playbookExample', 'Link to the original issue in each review...')}
                  onChange={(event) => setRoutine(event.target.value)}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-po-hi">
                    {t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
                  </span>
                  <span className="text-xs text-po-dim">
                    {checkIn
                      ? t('profile.ui.wakesUpOnScheduleToReviewOpenWork', 'Wakes up on schedule to review open work.')
                      : t('profile.ui.onlyRespondsWhenYouMessageFirst', 'Only responds when you message first.')}
                  </span>
                </div>
                <Switch
                  aria-label={t('profile.ui.automaticCheckIns', 'Automatic check-ins')}
                  checked={checkIn !== undefined}
                  onCheckedChange={(next) => setCheckIn(next ? DEFAULT_CHECK_IN_INTERVAL : undefined)}
                />
              </div>
              {checkIn ? (
                <div className="flex flex-wrap gap-2" role="group" aria-label={t('profile.ui.howOften', 'How often')}>
                  {CHECK_IN_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={checkIn === option.id}
                      onClick={() => setCheckIn(option.id)}
                      className={
                        checkIn === option.id
                          ? 'rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-2 text-sm font-semibold text-po-magenta focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green'
                          : 'rounded-md border border-po-border-soft bg-po-panel px-3 py-2 text-sm font-medium text-po-dim hover:border-po-border hover:text-po-hi focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green'
                      }
                    >
                      {checkInIntervalLabel(option.id, t)}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </CollapsibleContent>
        </Collapsible>
        {failure ? <p className="text-sm text-po-red">{failure}</p> : null}
      </div>

      <div className="flex items-center justify-end gap-2 px-5 py-3.5">
        <Button variant="outline" onClick={onCancel}>
          {t('profile.ui.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          disabled={!name.trim()}
          loading={creating}
          loadingLabel={t('profile.ui.creatingProfile', 'Creating profile')}
          onClick={() => void create()}
        >
          {t('profile.ui.create', 'Create')}
        </Button>
      </div>
    </Panel>
  );
}

export function DeleteProfileDialog({
  profile,
  open,
  onOpenChange,
  onConfirm,
}: {
  profile: Pick<SocialProfileItem, 'name' | 'displayName'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm?: () => SaveResult;
}) {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const confirm = async () => {
    if (!onConfirm) return onOpenChange(false);
    setDeleting(true);
    const problem = await onConfirm();
    setDeleting(false);
    setFailure(problem);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setFailure(undefined);
        onOpenChange(next);
      }}
    >
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle>{t('profile.delete.title', 'Delete {name}?', { name: profile.displayName })}</DialogTitle>
          <DialogDescription>
            {t(
              'profile.delete.description',
              'This removes {handle}, its local files and its memory from this computer. Past chat transcripts stay untouched.',
              { handle: socialHandle(profile.name) },
            )}
          </DialogDescription>
        </DialogHeader>
        {failure ? <p className="text-sm text-po-red">{failure}</p> : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('profile.ui.cancel', 'Cancel')}
          </Button>
          <Button
            variant="danger"
            loading={deleting}
            loadingLabel={t('profile.ui.deletingProfile', 'Deleting profile')}
            onClick={() => void confirm()}
          >
            {t('profile.ui.deleteProfile', 'Delete profile')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A dashboard tile body. The dashboard owns the title, frame, and outer padding. */
export function ProfileTileRows({
  profiles,
  defaultName,
  unavailable = false,
  onOpen,
  onOpenAll,
}: {
  profiles:
    | readonly (Pick<
        SocialProfileItem,
        'name' | 'displayName' | 'icon' | 'source' | 'activeState' | 'activeSummary'
      > & { workspaceId?: string; open?: () => void })[]
    | undefined;
  defaultName?: string;
  unavailable?: boolean;
  onOpen?: (name: string) => void;
  onOpenAll?: () => void;
}) {
  const t = useT();
  // While empty, the card's own action opens Profiles, so the footer button would repeat it.
  const empty = profiles?.length === 0 && !unavailable;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {profiles === undefined ? (
        <p role="status" className="text-sm text-po-dim">
          {t('profile.ui.loadingProfiles', 'Loading profiles…')}
        </p>
      ) : profiles.length ? (
        <ul className="divide-y divide-po-border-soft">
          {profiles.map((profile) => (
            <li key={JSON.stringify([profile.workspaceId, profile.name])}>
              <button
                type="button"
                disabled={!profile.open && !onOpen}
                onClick={profile.open ?? (() => onOpen?.(profile.name))}
                className="flex w-full items-center gap-3 py-3 text-left transition-colors first:pt-1 last:pb-1 hover:bg-po-deep/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
              >
                <AgentAvatar
                  name={profile.displayName}
                  seed={profile.name}
                  image={profile.icon}
                  state={profile.activeState}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-medium text-po-hi">{profile.displayName}</span>
                  <span className="block truncate text-sm text-po-dim">{profile.activeSummary ?? profile.source}</span>
                </span>
                {!profile.workspaceId && profile.name === defaultName ? (
                  <Badge tone="green">{t('profile.ui.default', 'Default')}</Badge>
                ) : null}
                {profile.open || onOpen ? (
                  <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-faint" />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : unavailable ? null : (
        <EmptyState
          size="compact"
          surface="plain"
          icon={<UserIcon />}
          title={t('profile.ui.noProfilesYet', 'No profiles yet')}
          description={t(
            'profile.ui.profilesGivePoANameARoutineAndMemory',
            'Profiles give Po a name, a routine and memory. Create one on the Profiles page.',
          )}
          action={onOpenAll ? { label: t('profile.ui.openProfiles', 'Open Profiles'), onAction: onOpenAll } : undefined}
        />
      )}
      {unavailable ? (
        <p role="status" className="text-sm text-po-dim">
          {t('profile.ui.someProfilesArenTAvailableRightNow', 'Some profiles aren’t available right now.')}
        </p>
      ) : null}
      {onOpenAll && !empty ? (
        <Button variant="outline" size="sm" className="w-full" onClick={onOpenAll}>
          {t('profile.ui.allProfiles', 'All profiles')}
        </Button>
      ) : null}
    </div>
  );
}
