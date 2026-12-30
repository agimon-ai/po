import { currentLocale, useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  ActivityIcon,
  AgentAvatar,
  type AgentAvatarSize,
  Avatar,
  AvatarFallback,
  AvatarImage,
  DownloadIcon,
  FileIcon,
  GearIcon,
  HomeIcon,
  AppWindowIcon,
  LanguagesIcon,
  LiveDuration,
  MessageIcon,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@agimon-ai/po-web-components';
import { HOST_SLOTS } from '@agimon-ai/po-web-dashboard';
import { LanguageMenu, MascotMark, PluginSurface, StagedUpdate } from '@agimon-ai/po-web-dashboard/views';
import { Fragment, useEffect, useState, type ComponentType, type ReactNode } from 'react';

import type { WindowKind } from '../_lib/windowLayout';
import type { RailFace } from './DesktopRail';
import { GLASS } from './DesktopWindow';

export interface BarProfile {
  label: string;
  initials: string;
  avatarUrl?: string;
}

export interface BarStack {
  root: string;
  label: string;
  kind: WindowKind;
  size: number;
  focused: boolean;
  minimized: boolean;
  /** The session's agent is working. */
  running?: boolean;
  /** How many things wait on the person in this session. */
  waiting?: number;
  /** Who works in the stack's session; absent for Settings and pages. */
  profile?: BarProfile;
  /** The stack's session is a persistent assistant, a coordinator, or one asleep between wakes. */
  assistant?: boolean;
  coordinator?: boolean;
  dormant?: boolean;
  /** The session's status line, aged by `clock` while it shows elapsed time. */
  status?: string;
  clock?: { label: string; since: number };
  /** Further hover lines: workspace and branch, what waits, how a click behaves. */
  details: readonly string[];
}

const ICONS: Record<WindowKind, ComponentType<{ className?: string; 'aria-hidden'?: boolean }>> = {
  session: MessageIcon,
  tab: FileIcon,
  settings: GearIcon,
  page: AppWindowIcon,
};

/** Two letters for an avatar fallback: first letters of two words, or one word's first two characters. */
function avatarInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  if (words.length > 1) {
    const first = Array.from(words[0] ?? '')[0] ?? '';
    const second = Array.from(words[1] ?? '')[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }
  return Array.from(words[0] ?? '')
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

/** A profile's face, its initials, or the session/conversation name's initials when no profile applies. */
export function ProfileAvatar({
  profile,
  fallbackName,
  className,
  assistant = false,
  coordinator = false,
  dormant = false,
  size = 'sm',
}: {
  profile: BarProfile | undefined;
  fallbackName?: string;
  className: string;
  /** An assistant face is the shared jade circle with its corner mark; an ordinary one stays a quiet circle. */
  assistant?: boolean;
  coordinator?: boolean;
  dormant?: boolean;
  size?: AgentAvatarSize;
}) {
  if (assistant || coordinator) {
    const image = profile?.avatarUrl?.trim();
    return (
      <AgentAvatar
        name={profile?.label || fallbackName || 'Po'}
        size={size}
        assistant={assistant}
        coordinator={coordinator}
        dormant={dormant}
        {...(image ? { image } : {})}
      />
    );
  }
  const avatarUrl = profile?.avatarUrl?.trim() || undefined;
  const avatarLabel = profile?.label || fallbackName;
  const fallback = profile
    ? profile.initials?.trim() || avatarInitials(profile.label)
    : fallbackName?.trim()
      ? avatarInitials(fallbackName)
      : 'PO';
  return (
    <Avatar key={avatarUrl ?? 'initials'} aria-label={avatarLabel} className={className}>
      {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-po-tint-magenta text-2xs font-semibold text-po-magenta">{fallback}</AvatarFallback>
    </Avatar>
  );
}

function BarButton({
  label,
  tip,
  shape = 'grid size-10 place-items-center',
  active,
  pressed,
  onClick,
  testId,
  children,
}: {
  label: string;
  /** What the tooltip shows; the label when absent. */
  tip?: ReactNode;
  shape?: string;
  active?: boolean;
  pressed?: boolean;
  onClick: () => void;
  testId?: string;
  children: ReactNode;
}) {
  // Buttons name themselves on hover and focus, above the bar.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={pressed}
          data-testid={testId}
          onClick={onClick}
          className={`relative ${shape} shrink-0 rounded-xl focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none ${
            active ? 'bg-po-panel text-po-hi shadow-sm' : 'text-po-dim hover:bg-po-panel/70'
          }`}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={8}>
        {tip ?? label}
      </TooltipContent>
    </Tooltip>
  );
}

function StackTip({ stack }: { stack: BarStack }) {
  return (
    <span data-testid={`desktop-bar-tip-${stack.root}`} className="flex max-w-72 flex-col gap-0.5 py-0.5">
      <span className="truncate font-semibold text-po-hi">{stack.label}</span>
      {stack.profile ? <span className="truncate text-po-dim">{stack.profile.label}</span> : null}
      {stack.clock ? (
        <LiveDuration label={stack.clock.label} since={stack.clock.since} className="truncate text-po-dim" />
      ) : stack.status ? (
        <span className="truncate text-po-dim">{stack.status}</span>
      ) : null}
      {stack.details.map((line) => (
        <span key={line} className="truncate text-po-dim">
          {line}
        </span>
      ))}
    </span>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <time dateTime={now.toISOString()} className="flex shrink-0 flex-col items-end px-2 leading-tight max-sm:hidden">
      <span className="text-base font-semibold text-po-hi">
        {new Intl.DateTimeFormat(currentLocale(), { hour: '2-digit', minute: '2-digit' }).format(now)}
      </span>
      <span className="text-sm text-po-dim">
        {new Intl.DateTimeFormat(currentLocale(), { weekday: 'short', day: 'numeric', month: 'short' }).format(now)}
      </span>
    </time>
  );
}

/**
 * The floating bar: the Po button that opens the menu, one button per window stack, what waits
 * on the person, remote access, the Activity toggle, the language switch and the clock.
 */
export function DesktopBar({
  accountBrand,
  menuOpen,
  menuTrigger,
  stacks,
  waiting,
  menuWaiting = 0,
  menuRunning = 0,
  faces,
  face,
  railShown,
  homeShown,
  homeAttentionCount = 0,
  onHome,
  onStack,
  onFace,
}: {
  accountBrand?: ReactNode;
  menuOpen: boolean;
  /** Wraps the Po button so the menu can anchor to it. */
  menuTrigger: (button: ReactNode) => ReactNode;
  stacks: readonly BarStack[];
  waiting: number;
  /** What waits on the person in sessions without a bar button; shown on the Po button. */
  menuWaiting?: number;
  /** Running sessions without a bar button; shown on the Po button's lower corner. */
  menuRunning?: number;
  /** The right rail's tabs, Activity first and Context last. */
  faces: readonly RailFace[];
  /** The tab picked last, which the right column shows while it is open. */
  face: string;
  railShown: boolean;
  /** Every window is set aside, so the desktop shows Home. */
  homeShown: boolean;
  /** Actionable approvals and feedback waiting on Home; shown on the Home button. */
  homeAttentionCount?: number;
  /** Sets the windows aside to show Home, or brings them back. */
  onHome: () => void;
  onStack: (root: string) => void;
  /** Shows that tab's panel, or hides the column when it is already on show. */
  onFace: (id: string) => void;
}) {
  const t = useT();
  const waitingFor = (count: number) => t('templateDesktop.bar.waitingForYou', '{count} waiting for you', { count });
  const shownFace = railShown ? face : null;
  const activityWaiting = faces.find((entry) => entry.id === 'activity')?.badge ?? 0;
  const toggleFace = activityWaiting > 0 ? 'activity' : face;
  const toggleLabel =
    shownFace === toggleFace
      ? t('templateDesktop.bar.hideRail', 'Hide the rail')
      : t('templateDesktop.bar.showRail', 'Show the rail');
  // Neighbouring faces that name the same piece of work, such as a canvas's face and its conversation, read as one group.
  const faceRuns = faces.reduce<RailFace[][]>((runs, entry) => {
    const last = runs.at(-1);
    if (entry.group !== undefined && last?.[0]?.group === entry.group) last.push(entry);
    else runs.push([entry]);
    return runs;
  }, []);
  return (
    <footer className={`relative mx-3 mb-3 flex h-14 shrink-0 items-center gap-1 rounded-2xl px-2 shadow-lg ${GLASS}`}>
      {accountBrand}
      {menuTrigger(
        <button
          type="button"
          aria-label={[
            t('templateDesktop.bar.openMenu', 'Open the Po menu'),
            menuWaiting > 0 ? waitingFor(menuWaiting) : undefined,
            menuRunning > 0
              ? t('templateDesktop.bar.runningCount', '{count} running', { count: menuRunning })
              : undefined,
          ]
            .filter(Boolean)
            .join(', ')}
          data-testid="desktop-po-button"
          className={`flex h-10 shrink-0 items-center gap-2 rounded-xl pr-3 pl-1.5 focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none ${
            menuOpen ? 'bg-po-panel shadow-sm' : 'hover:bg-po-panel/70'
          }`}
        >
          {/* As on Elegant's sessions button: a rose count of what waits on top, Po's running work in jade below. */}
          <span className="relative shrink-0">
            <MascotMark size={28} className="rounded-lg shadow-sm" />
            {menuWaiting > 0 ? (
              <span
                aria-hidden
                data-testid="desktop-po-waiting"
                className="absolute -top-1.5 -right-1.5 min-w-4 rounded-full bg-po-magenta px-1 text-center text-2xs leading-4 font-semibold text-po-bg"
              >
                {menuWaiting > 9 ? '9+' : menuWaiting}
              </span>
            ) : null}
            {menuRunning > 0 ? (
              <span
                aria-hidden
                data-testid="desktop-po-running"
                className="absolute -right-1.5 -bottom-1.5 min-w-4 rounded-full bg-po-green px-1 text-center text-2xs leading-4 font-semibold text-po-bg"
              >
                {menuRunning > 9 ? '9+' : menuRunning}
              </span>
            ) : null}
          </span>
          {/* no-untranslated-jsx: ignore - Po is the product brand name. */}
          <span className="text-base font-semibold text-po-hi max-sm:hidden">Po</span>
        </button>,
      )}
      <BarButton
        label={[
          homeShown
            ? t('templateDesktop.bar.backToWindows', 'Back to your windows')
            : t('templateDesktop.bar.showHome', 'Show Home'),
          homeAttentionCount > 0 ? waitingFor(homeAttentionCount) : undefined,
        ]
          .filter(Boolean)
          .join(', ')}
        active={homeShown}
        pressed={homeShown}
        onClick={onHome}
        testId="desktop-home"
      >
        <HomeIcon aria-hidden className="size-5" />
        {homeAttentionCount > 0 ? (
          <span
            aria-hidden
            data-testid="desktop-home-attention"
            className="absolute top-0 -right-1 min-w-4 rounded-full bg-po-magenta px-1 text-center text-2xs leading-4 font-semibold text-po-bg"
          >
            {homeAttentionCount > 99 ? '99+' : homeAttentionCount}
          </span>
        ) : null}
      </BarButton>
      <span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-po-border-soft" />
      {/* A spinning ring's box grows as it turns; room above and below, and no vertical scroll, keep a scrollbar from flashing. */}
      <nav
        aria-label={t('templateDesktop.bar.openWindows', 'Open windows')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-1"
      >
        {stacks.map((stack) => {
          const Glyph = ICONS[stack.kind];
          return (
            <BarButton
              key={stack.root}
              testId={`desktop-bar-${stack.root}`}
              label={[
                stack.label,
                stack.running ? t('templateDesktop.bar.running', 'running') : undefined,
                stack.waiting ? waitingFor(stack.waiting) : undefined,
                stack.size > 1
                  ? t('templateDesktop.bar.stacked', '{count} windows stacked. Swap the stack', { count: stack.size })
                  : undefined,
              ]
                .filter(Boolean)
                .join(', ')}
              tip={<StackTip stack={stack} />}
              shape="flex h-10 max-w-48 items-center gap-2 pr-3 pl-2"
              active={stack.focused}
              pressed={stack.focused}
              onClick={() => onStack(stack.root)}
            >
              {stack.kind === 'session' || stack.kind === 'tab' ? (
                <span className="relative shrink-0">
                  <ProfileAvatar
                    profile={stack.profile}
                    fallbackName={stack.label}
                    className="size-6"
                    assistant={stack.assistant === true}
                    coordinator={stack.coordinator === true}
                    dormant={stack.dormant === true}
                  />
                  {/* Po's own work in jade: a ring that turns while the agent runs. */}
                  {stack.running ? (
                    <span
                      aria-hidden
                      data-testid={`desktop-bar-running-${stack.root}`}
                      className="absolute -inset-1 animate-spin rounded-full border-2 border-po-green/25 border-t-po-green motion-reduce:animate-none"
                    />
                  ) : null}
                  {/* What waits on the person, as a gentle rose count on top. */}
                  {stack.waiting ? (
                    <span
                      aria-hidden
                      data-testid={`desktop-bar-waiting-${stack.root}`}
                      className="absolute -top-2 -right-2 min-w-4 rounded-full bg-po-magenta px-1 text-center text-2xs leading-4 font-semibold text-po-bg"
                    >
                      {stack.waiting > 99 ? '99+' : stack.waiting}
                    </span>
                  ) : null}
                </span>
              ) : (
                <Glyph aria-hidden className="size-5 shrink-0" />
              )}
              <span className="min-w-0 truncate text-sm font-medium">{stack.label}</span>
              {stack.size > 1 ? (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 grid size-4 place-items-center rounded-full bg-po-panel text-2xs font-semibold text-po-hi shadow-sm ring-1 ring-po-border"
                >
                  {stack.size}
                </span>
              ) : null}
              <span
                aria-hidden
                className={`absolute bottom-0.5 left-1/2 h-1 -translate-x-1/2 rounded-full ${
                  stack.focused ? 'w-4 bg-po-green' : stack.minimized ? 'w-1 bg-po-faint' : 'w-1.5 bg-po-dim'
                }`}
              />
            </BarButton>
          );
        })}
      </nav>
      {waiting > 0 ? (
        <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-po-tint-magenta px-2.5 py-1 text-sm text-po-magenta max-sm:hidden">
          <span aria-hidden className="size-1.5 rounded-full bg-po-magenta" />
          {waitingFor(waiting)}
        </span>
      ) : null}
      <div data-rail-status="desktop-action" className="contents">
        <PluginSurface slot={HOST_SLOTS.railStatus} sessionId={null} />
      </div>
      {faces.length > 0 ? (
        <span aria-hidden className="mx-1 h-6 w-px shrink-0 bg-po-border-soft max-sm:hidden" />
      ) : null}
      {/* The rail's tabs live in the bar: one picks what the right column shows, picking it again hides it. */}
      <nav
        aria-label={t('templateDesktop.bar.rail', 'Rail')}
        className="flex shrink-0 items-center gap-0.5 max-sm:hidden"
      >
        {faceRuns.map((run) => {
          const buttons = run.map(({ id, label, icon: Glyph, badge }) => {
            // Activity counts what waits on the person, a gentle rose ask; other faces count what is new, in jade.
            const ask = id === 'activity';
            return (
              <BarButton
                key={id}
                testId={`desktop-face-${id}`}
                label={[
                  shownFace === id ? t('templateDesktop.bar.hideFace', 'Hide {label}', { label }) : label,
                  badge > 0
                    ? ask
                      ? waitingFor(badge)
                      : t('templateDesktop.bar.newCount', '{count} new', { count: badge })
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(', ')}
                active={shownFace === id}
                pressed={shownFace === id}
                onClick={() => onFace(id)}
              >
                <Glyph aria-hidden className="size-4" />
                {badge > 0 ? (
                  <span
                    aria-hidden
                    data-testid={`desktop-face-badge-${id}`}
                    className={`absolute top-0.5 right-0 rounded-full px-1 text-2xs leading-4 font-semibold text-po-bg ${
                      ask ? 'bg-po-magenta' : 'bg-po-green'
                    }`}
                  >
                    {badge > 99 ? '99+' : badge}
                  </span>
                ) : null}
              </BarButton>
            );
          });
          const group = run[0]?.group;
          return run.length > 1 && group !== undefined ? (
            <div
              key={`group-${run[0]?.id}`}
              role="group"
              aria-label={group}
              className="flex items-center gap-0.5 rounded-xl bg-po-panel/60"
            >
              {buttons}
            </div>
          ) : (
            <Fragment key={run[0]?.id}>{buttons}</Fragment>
          );
        })}
      </nav>
      {/* Waiting requests take precedence over the last picked tab on phones. */}
      {faces.length > 0 ? (
        <span className="sm:hidden">
          <BarButton
            label={activityWaiting > 0 ? [toggleLabel, waitingFor(activityWaiting)].join(', ') : toggleLabel}
            shape="grid size-11 place-items-center"
            active={shownFace === toggleFace}
            pressed={shownFace === toggleFace}
            onClick={() => onFace(toggleFace)}
            testId="desktop-rail-toggle"
          >
            <ActivityIcon aria-hidden className="size-4" />
            {activityWaiting > 0 ? (
              <span
                aria-hidden
                data-testid="desktop-rail-waiting"
                className="absolute top-0.5 right-0 rounded-full bg-po-magenta px-1 text-2xs leading-4 font-semibold text-po-bg"
              >
                {activityWaiting > 99 ? '99+' : activityWaiting}
              </span>
            ) : null}
          </BarButton>
        </span>
      ) : null}
      {/* The bar's own control look; the menu owns the trigger, so it names itself with a title, not a tooltip. */}
      <LanguageMenu>
        {(label) => (
          <button
            type="button"
            data-testid="desktop-language"
            title={label}
            aria-label={label}
            className="grid size-10 shrink-0 place-items-center rounded-xl text-po-dim hover:bg-po-panel/70 focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none max-sm:hidden"
          >
            <LanguagesIcon aria-hidden className="size-4" />
          </button>
        )}
      </LanguageMenu>
      <StagedUpdate>
        {({ label, phase, apply }) => (
          <BarButton label={label} onClick={apply} testId="staged-update-apply">
            {phase === 'failed' ? (
              <AlertIcon aria-hidden className="size-4 text-po-yellow" />
            ) : (
              <DownloadIcon
                aria-hidden
                className={`size-4 text-po-green ${phase === 'applying' ? 'motion-safe:animate-pulse' : ''}`}
              />
            )}
          </BarButton>
        )}
      </StagedUpdate>
      <Clock />
    </footer>
  );
}
