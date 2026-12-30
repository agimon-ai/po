import { useT } from '@agimon-ai/po-core/web';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  Button,
  EmptyState,
  GlobeIcon,
  Input,
  LockIcon,
  RefreshIcon,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import type { BrowseInteractAction } from '../../../../../types/webBrowseActivity';
import { framePoint, keyAction } from '../_lib/browseLive';
import {
  liveStatus,
  notCurrentCopy,
  type BrowserIdentityView,
  type BrowserNotCurrent,
  type BrowserTabView,
} from '../_lib/browseModel';

/** The current state of a Snapshot to Author action. */
export type BrowserSnapshotState = 'idle' | 'taking' | { error: string };

export interface BrowserLiveViewProps {
  identity: BrowserIdentityView;
  tab: BrowserTabView;
  /** Latest frame of the tab as an image URL; absent until the first frame arrives. */
  frameSrc?: string;
  /** Called when the current frame image finishes decoding/loading, for live stream ACK flow control. */
  onFrameLoad?: () => void;
  /** Stands in for the frame in stories; runtime passes frameSrc. */
  frame?: ReactNode;
  /** The tab or its browser went away; the last frame stays, muted. */
  closed?: boolean;
  /** Why the frame is not current, e.g. "Po is on another tab". */
  stale?: string;
  /** Absent hides the button. */
  snapshot?: BrowserSnapshotState;
  onSnapshot?: () => void;
  /** Why the page is not current; shows the cause and the way back over the last frame. */
  notCurrent?: BrowserNotCurrent;
  /** Absent hides the button; a temporary browser has no profile to wake. */
  onWake?: () => void;
  onOpenBrowsers?: () => void;
  /** True while the person drives the page; clicks, scrolls and keys on the frame go to it. */
  control?: boolean;
  /** Absent keeps the tab view only, e.g. once it closed or while it is not current. */
  onToggleControl?: () => void;
  onAction?: (action: BrowseInteractAction) => void;
  /** Why the page refused input, in plain words. */
  controlNotice?: string;
}

/** Scroll ticks inside this window go to the page as one wheel, so a fling is one request, not fifty. */
const WHEEL_BATCH_MS = 80;
const WHEEL_DELTA_MAX = 5000;

/**
 * One browser tab, watched live in a temporary session tab. It starts view only,
 * so watching never interrupts Po mid-step; Take control hands the person the
 * page's clicks, scrolls and keys. The host tab bar owns closing it.
 */
export function BrowserLiveView({
  identity,
  tab,
  frameSrc,
  onFrameLoad,
  frame,
  closed = false,
  stale,
  snapshot,
  onSnapshot,
  notCurrent,
  onWake,
  onOpenBrowsers,
  control = false,
  onToggleControl,
  onAction,
  controlNotice,
}: BrowserLiveViewProps) {
  const t = useT();
  const { live, badge, footer } = liveStatus(t, identity, tab, closed, stale);
  const secure = tab.url.startsWith('https://');
  const hasFrame = frameSrc !== undefined || frame !== undefined;
  const image = useRef<HTMLImageElement>(null);
  const driving = control && onAction !== undefined;

  return (
    <section
      data-testid="browser-live-view"
      data-aside-footer=""
      data-closed={closed}
      aria-label={t('browse.live.viewLabel', '{title}, live view', { title: tab.title })}
      className="@container flex min-h-0 flex-1 flex-col gap-3 px-6 py-4"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-2 [[data-conversation-aside]_&]:@max-md:flex-col [[data-conversation-aside]_&]:@max-md:items-stretch [[data-conversation-aside]_&]:@max-md:*:flex-none">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2.5">
          <span className="max-w-[45%] shrink-0 truncate text-base font-semibold text-po-hi">{identity.name}</span>
          <span className="text-xs text-po-faint">›</span>
          <span className="min-w-0 truncate text-base text-po-text">{tab.title}</span>
          <StatusBadge tone={live ? 'running' : 'neutral'} data-testid="browser-live-state">
            {badge}
          </StatusBadge>
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-2 @max-md:w-full">
          {control ? null : (
            <span className="shrink-0 text-sm text-po-dim">{t('browse.ui.viewOnly', 'View only')}</span>
          )}
          {onToggleControl ? (
            <Button
              size="xs"
              variant={control ? 'primary' : 'outline'}
              className="rounded-full"
              data-testid="browser-live-control"
              aria-pressed={control}
              disabled={!hasFrame}
              onClick={onToggleControl}
            >
              {control ? t('browse.live.inControl', 'In control') : t('browse.live.takeControl', 'Take control')}
            </Button>
          ) : null}
          {snapshot === undefined ? null : (
            <SnapshotButton state={snapshot} disabled={closed || !hasFrame} onSnapshot={onSnapshot} />
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-po-border">
        <div className="flex min-w-0 items-center gap-1.5 border-b border-po-border bg-po-panel px-3 py-1.5">
          {driving ? <NavButtons onAction={onAction} /> : null}
          {secure ? (
            <LockIcon
              aria-label={t('browse.ui.secureConnection', 'Secure connection')}
              className="size-3 shrink-0 text-po-dim"
            />
          ) : (
            <GlobeIcon aria-label={t('browse.ui.notSecure', 'Not secure')} className="size-3 shrink-0 text-po-dim" />
          )}
          <span data-testid="browser-live-url" className="min-w-0 flex-1 truncate font-mono text-sm text-po-text">
            {tab.url}
          </span>
        </div>
        <div className="relative min-h-0 flex-1">
          <div className={`absolute inset-0 bg-po-bg ${closed ? 'opacity-50 grayscale' : ''}`}>
            {frameSrc ? (
              <img
                ref={image}
                src={frameSrc}
                alt={t('browse.live.imageLabel', 'Live view of {title}', { title: tab.title })}
                className="absolute inset-0 size-full object-contain object-top"
                onLoad={onFrameLoad}
              />
            ) : frame ? (
              frame
            ) : notCurrent ? null : (
              <span className="absolute inset-0 flex items-center justify-center text-sm text-po-dim">
                {closed
                  ? t('browse.ui.thisTabClosedBeforeTheFirstFrame', 'This tab closed before the first frame')
                  : t('browse.ui.waitingForTheFirstFrame', 'Waiting for the first frame')}
              </span>
            )}
          </div>
          {driving && frameSrc && !notCurrent ? (
            <ControlSurface image={image} title={tab.title} onAction={onAction} />
          ) : null}
          {notCurrent ? <NotCurrentNotice state={notCurrent} onWake={onWake} onOpenBrowsers={onOpenBrowsers} /> : null}
        </div>
      </div>

      {driving ? <TypeBar onAction={onAction} /> : null}
      {notCurrent ? null : (
        <span
          data-testid="browser-live-footer"
          className="truncate text-sm text-po-dim [[data-conversation-aside]_&]:pr-32"
        >
          {controlNotice ?? footer}
        </span>
      )}
    </section>
  );
}

/** The cause over a frame that is no longer current, and the one or two ways back to a live page. */
function NotCurrentNotice({
  state,
  onWake,
  onOpenBrowsers,
}: {
  state: BrowserNotCurrent;
  onWake?: () => void;
  onOpenBrowsers?: () => void;
}) {
  const t = useT();
  const { title, description } = notCurrentCopy(t, state);
  const wake = state.cause === 'closed' ? undefined : onWake;
  return (
    <div
      data-testid="browser-live-not-current"
      data-cause={state.cause}
      className="absolute inset-0 flex overflow-auto bg-po-bg/70"
    >
      <EmptyState
        size="panel"
        surface="plain"
        tone={state.cause === 'wake-failed' ? 'error' : 'neutral'}
        title={title}
        description={description}
        action={
          wake
            ? {
                label: t('browse.live.wakeAndWatch', 'Wake and watch'),
                onAction: wake,
                loading: state.cause === 'waking',
                testId: 'browser-live-wake',
              }
            : undefined
        }
        secondaryAction={
          onOpenBrowsers
            ? {
                label: t('browse.live.openBrowsers', 'Open Browsers'),
                onAction: onOpenBrowsers,
                testId: 'browser-live-open-browsers',
              }
            : undefined
        }
      />
    </div>
  );
}

function NavButtons({ onAction }: { onAction: (action: BrowseInteractAction) => void }) {
  const t = useT();
  const nav = [
    { kind: 'back', label: t('browse.live.back', 'Back'), Icon: ArrowLeftIcon },
    { kind: 'forward', label: t('browse.live.forward', 'Forward'), Icon: ArrowRightIcon },
    { kind: 'reload', label: t('browse.live.reload', 'Reload'), Icon: RefreshIcon },
  ] as const;
  return (
    <span className="-my-1 -ml-1.5 flex shrink-0 items-center">
      {nav.map(({ kind, label, Icon }) => (
        <Button
          key={kind}
          size="icon"
          variant="ghost"
          aria-label={label}
          title={label}
          data-testid={`browser-live-${kind}`}
          onClick={() => onAction({ kind })}
        >
          <Icon className="size-3.5" />
        </Button>
      ))}
    </span>
  );
}

/**
 * The frame while the person drives it: a click or double click lands where it fell on the page,
 * a scroll scrolls there, and keys go to the page while the frame has focus.
 */
function ControlSurface({
  image,
  title,
  onAction,
}: {
  image: RefObject<HTMLImageElement | null>;
  title: string;
  onAction: (action: BrowseInteractAction) => void;
}) {
  const t = useT();
  const wheel = useRef<{ x: number; y: number; deltaX: number; deltaY: number; timer: ReturnType<typeof setTimeout> }>(
    undefined,
  );
  useEffect(() => () => clearTimeout(wheel.current?.timer), []);
  const pointOf = (event: { clientX: number; clientY: number }) => {
    const img = image.current;
    if (!img) return undefined;
    const box = img.getBoundingClientRect();
    return framePoint(
      box,
      { width: img.naturalWidth, height: img.naturalHeight },
      { x: event.clientX - box.left, y: event.clientY - box.top },
      'top',
    );
  };
  const clamp = (delta: number) => Math.max(-WHEEL_DELTA_MAX, Math.min(WHEEL_DELTA_MAX, delta));
  return (
    <div
      role="application"
      tabIndex={0}
      data-testid="browser-live-surface"
      aria-label={t(
        'browse.live.surfaceLabel',
        '{title}, you are in control. Keys go to the page; Shift+Tab leaves it.',
        { title },
      )}
      className="absolute inset-0 cursor-default outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:ring-inset"
      onClick={(event) => {
        const point = pointOf(event);
        // The second click of a double click sends `dblclick`, so the page sees one double click.
        if (point) onAction({ kind: event.detail >= 2 ? 'dblclick' : 'click', ...point });
      }}
      onWheel={(event) => {
        const point = pointOf(event);
        if (!point) return;
        const pending = wheel.current;
        if (pending) {
          pending.deltaX += event.deltaX;
          pending.deltaY += event.deltaY;
          return;
        }
        wheel.current = {
          ...point,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          timer: setTimeout(() => {
            const sent = wheel.current;
            wheel.current = undefined;
            if (sent)
              onAction({ kind: 'wheel', x: sent.x, y: sent.y, deltaX: clamp(sent.deltaX), deltaY: clamp(sent.deltaY) });
          }, WHEEL_BATCH_MS),
        };
      }}
      onKeyDown={(event) => {
        // Tab moves focus on the driven page; Shift+Tab is left alone so focus can leave the frame.
        const action = keyAction(event);
        if (!action) return;
        event.preventDefault();
        onAction(action);
      }}
      onPaste={(event) => {
        const text = event.clipboardData.getData('text/plain').slice(0, 1000);
        if (!text) return;
        event.preventDefault();
        onAction({ kind: 'type', text });
      }}
    />
  );
}

/** A touch screen has no keys to press on the frame, so typing goes through a field. */
function TypeBar({ onAction }: { onAction: (action: BrowseInteractAction) => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const send = (enter: boolean) => {
    if (text) onAction({ kind: 'type', text: text.slice(0, 1000) });
    if (enter) onAction({ kind: 'key', key: 'Enter' });
    setText('');
  };
  return (
    <form
      className="hidden items-center gap-2 pointer-coarse:flex"
      onSubmit={(event) => {
        event.preventDefault();
        send(true);
      }}
    >
      <Input
        size="lg"
        className="min-w-0 flex-1"
        data-testid="browser-live-type"
        aria-label={t('browse.live.typeLabel', 'Type into the page')}
        placeholder={t('browse.live.typeLabel', 'Type into the page')}
        enterKeyHint="send"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <Button size="lg" variant="outline" type="button" disabled={!text} onClick={() => send(false)}>
        {t('browse.live.type', 'Type')}
      </Button>
    </form>
  );
}

function SnapshotButton({
  state,
  disabled,
  onSnapshot,
}: {
  state: BrowserSnapshotState;
  disabled: boolean;
  onSnapshot?: () => void;
}) {
  const t = useT();
  return (
    <span className="flex shrink-0 items-center gap-2">
      {typeof state === 'object' ? (
        <span role="alert" className="max-w-48 truncate text-sm text-po-red" title={state.error}>
          {state.error}
        </span>
      ) : null}
      <Button
        size="xs"
        variant="outline"
        data-testid="browser-live-snapshot"
        disabled={disabled}
        loading={state === 'taking'}
        loadingLabel={t('browse.ui.takingSnapshot', 'Taking snapshot')}
        onClick={onSnapshot}
      >
        {t('browse.ui.snapshotToAuthor', 'Snapshot to Author')}
      </Button>
    </span>
  );
}
