import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CloseIcon,
  KebabIcon,
  ListIcon,
  PaperclipIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SlidersIcon,
  SparklesIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { HOST_SLOTS } from '../../lib/pluginRegistry';
import { pluginSlotFills } from '../../lib/pluginSlotProps';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';

const diamond =
  'absolute flex size-24 rotate-45 flex-col items-center justify-center rounded-3xl border border-po-hi/20 bg-po-panel/85 p-0 text-po-hi shadow-xl backdrop-blur-xl hover:bg-po-tint-green focus-within:ring-2 focus-within:ring-po-green';
const diamondFace = 'flex -rotate-45 flex-col items-center gap-1 text-sm';
const diamondLeft = 'top-1/2 left-6 -translate-y-1/2';
const diamondRight = 'top-1/2 right-6 -translate-y-1/2';
const diamondBottom = 'bottom-6 left-1/2 -translate-x-1/2';

export function PlayActions({
  sessionId,
  open,
  onOpenChange,
  tapered = false,
  composerActionsExternal = false,
  fileInput,
  canQueue,
  queue,
  destination,
  controls,
  actions,
  menu,
}: {
  sessionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tapered?: boolean;
  composerActionsExternal?: boolean;
  fileInput: ReactNode;
  canQueue: boolean;
  queue: () => void;
  destination: ReactNode;
  controls: ReactNode;
  actions: ReactNode;
  menu: ReactNode;
}) {
  const t = useT();
  const petal = tapered
    ? 'absolute flex size-24 flex-col items-center justify-center border border-po-hi/25 bg-po-panel/90 p-0 text-po-hi shadow-xl backdrop-blur-xl hover:bg-po-tint-green focus-within:ring-2 focus-within:ring-po-green'
    : diamond;
  const face = tapered ? 'flex flex-col items-center gap-1 text-sm' : diamondFace;
  const left = tapered ? 'top-1/2 left-1 -translate-y-1/2 rounded-petal-left' : diamondLeft;
  const right = tapered ? 'top-1/2 right-1 -translate-y-1/2 rounded-petal-right' : diamondRight;
  const bottom = tapered ? 'bottom-1 left-1/2 -translate-x-1/2 rounded-petal-bottom' : diamondBottom;
  const slots = usePluginSlotProps(sessionId);
  const fills = composerActionsExternal ? [] : pluginSlotFills(HOST_SLOTS.composerActions, sessionId);
  // Only a single known icon action fits a petal. Other fills keep their own layout in overflow.
  const voice = slots.registeredModes?.includes('voice-auto') && fills.length === 1 && fills[0]?.id === 'voice';
  const hasPlugins =
    (!voice && fills.some((fill) => fill.id !== 'voice' || slots.registeredModes?.includes('voice-auto'))) ||
    pluginSlotFills(HOST_SLOTS.composerMenu, sessionId).length > 0;
  const overflowQueue = destination && voice;
  const overflowPlugins = (destination || voice) && hasPlugins;
  const label = t('webDashboard.session.actions', 'Actions');
  const more = t('webDashboard.session.more', 'More');
  const enqueue = () => {
    queue();
    onOpenChange(false);
  };
  const queuePetal = (position: string) => (
    <Button
      variant="ghost"
      className={petal + ' ' + position}
      disabled={!canQueue}
      onClick={enqueue}
      data-testid="composer-queue"
    >
      <span className={face}>
        <ListIcon aria-hidden className="size-6" />
        {t('webDashboard.session.queue', 'Queue')}
      </span>
    </Button>
  );
  const panel = (position: string, icon: ReactNode, title: string, children: ReactNode) => (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" className={petal + ' ' + position}>
          <span className={face}>
            {icon}
            {title}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        collisionPadding={12}
        aria-label={title}
        className="max-h-[var(--radix-popover-content-available-height)] w-96 gap-2 overflow-auto p-2 [&_footer]:flex-wrap [&_footer]:px-0 [&_footer]:pb-0"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
  const plugins = (
    <>
      {!voice && <div className="flex flex-wrap gap-2">{actions}</div>}
      <div onClick={() => onOpenChange(false)}>{menu}</div>
    </>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={label}
          data-testid="composer-attach"
          aria-expanded={open}
          data-play-actions-open={open || undefined}
          className="size-11 rounded-full p-0 text-po-yellow"
        >
          <SparklesIcon aria-hidden className="size-5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        sideOffset={20}
        collisionPadding={8}
        data-testid="composer-menu"
        aria-label={label}
        className="max-h-[var(--radix-popover-content-available-height)] w-72 overflow-auto border-0 bg-transparent shadow-none"
      >
        <div className="relative h-72 shrink-0">
          {/* prefer-shared-primitive: ignore -- keep the native file input over the iOS tap target. */}
          <label
            className={
              tapered
                ? petal +
                  ' top-1 left-1/2 -translate-x-1/2 overflow-hidden rounded-petal-top bg-po-green text-po-bg has-disabled:opacity-50'
                : petal +
                  ' top-6 left-1/2 -translate-x-1/2 overflow-hidden border-po-green bg-po-panel has-disabled:opacity-50'
            }
            data-testid="composer-attach-row"
          >
            <span className={face}>
              <PaperclipIcon aria-hidden className="size-6" />
              {t('webDashboard.session.attach', 'Attach')}
            </span>
            {fileInput}
          </label>
          {voice ? (
            <div className={petal + ' ' + left}>
              <div className={face + ' [&_button]:size-11 [&_svg]:size-6'}>
                {actions}
                {t('webDashboard.session.voice', 'Voice')}
              </div>
            </div>
          ) : (
            queuePetal(left)
          )}
          {destination
            ? panel(
                right,
                <UsersIcon aria-hidden className="size-6" />,
                t('webDashboard.session.audience', 'Audience'),
                destination,
              )
            : voice
              ? queuePetal(right)
              : hasPlugins && panel(right, <KebabIcon aria-hidden className="size-6" />, more, plugins)}
          {(controls || overflowQueue || overflowPlugins) &&
            panel(
              bottom,
              <SlidersIcon aria-hidden className="size-6" />,
              controls ? t('webDashboard.session.runControls', 'Run') : more,
              <>
                {controls}
                {overflowQueue ? (
                  <Button disabled={!canQueue} onClick={enqueue} data-testid="composer-queue">
                    {t('webDashboard.session.queueMessage', 'Queue message')}
                  </Button>
                ) : null}
                {overflowPlugins ? plugins : null}
              </>,
            )}
          <Button
            variant="outline"
            aria-label={t('webDashboard.session.closeActions', 'Close actions')}
            onClick={() => onOpenChange(false)}
            className="absolute top-1/2 left-1/2 size-12 -translate-x-1/2 -translate-y-1/2 rounded-full bg-po-panel p-0 text-po-hi shadow-lg"
          >
            <CloseIcon aria-hidden className="size-5" />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
