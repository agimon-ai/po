import { PO_REGIONS, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  ChevronRightIcon,
  GearIcon,
  GridIcon,
  HomeIcon,
  AudioLinesIcon,
  CloseIcon,
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverClose,
  PlusIcon,
  PuzzleIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { dashboardRouteFrom, HOST_SLOTS, sessionsStore } from '@agimon-ai/po-web-dashboard';
import { PluginSurface } from '@agimon-ai/po-web-dashboard/views';
import { useBlocker, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';

export type VoiceMode = 'daily' | 'live';
interface Props {
  voiceMode?: VoiceMode;
  onVoice: (mode: VoiceMode) => void;
  opening?: boolean;
  onHome: () => void;
  onCrew: () => void;
  onCreate?: () => void;
  sessionId?: string | null;
  onMore: () => void;
}
export function StudioDock({ onHome, onCrew, onCreate, sessionId, voiceMode, onVoice, opening, onMore }: Props) {
  const t = useT();
  const navigate = useNavigate();
  const voice = useRef<HTMLDivElement>(null);
  const appsLabel = t('outback.dock.apps', 'Apps');
  const [appsOpen, setAppsOpen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  useBlocker({
    disabled: !sessionId,
    enableBeforeUnload: false,
    shouldBlockFn: ({ next }) => {
      // Browsing does not change ownership. Protect a microphone that may still be listening.
      const owner = voice.current?.querySelector('[data-outback-voice-active="true"]');
      if (!owner || owner.getAttribute('data-outback-voice-muted') === 'true') return false;
      const destination = dashboardRouteFrom({ location: next, matches: [next] });
      if (destination.kind === 'settings' || destination.kind === 'page' || destination.sessionId === sessionId)
        return false;
      if (destination.sessionId && destination.sessionId === sessionsStore.state.transferringToId) return false;
      setBlocked(true);
      return true;
    },
  });
  const items = [
    [t('webDashboard.plugins.title', 'Plugins'), () => void navigate({ to: '/plugins' }), PuzzleIcon],
    ['Home', onHome, HomeIcon],
    ['Sessions', onCrew, UsersIcon],
    ['New session', onCreate, PlusIcon],
    ['Settings', onMore, GearIcon],
  ] as const;
  return (
    <nav
      data-po-region={PO_REGIONS.controls}
      aria-label={t('outback.dock.camp', 'Camp')}
      className="w-max max-w-[calc(100%-24px)] overflow-x-auto border border-po-border/80 bg-po-panel/92 px-2 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.09),0_12px_36px_rgba(8,10,16,0.36)] backdrop-blur-2xl"
      style={{
        position: 'absolute',
        bottom: 'calc(14px + env(safe-area-inset-bottom))',
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        alignItems: 'center',
        gap: 'clamp(4px, calc(4vw - 12px), 6px)',
        zIndex: 20,
        borderRadius: 999,
      }}
    >
      <Dialog open={blocked} onOpenChange={setBlocked}>
        <DialogContent className="gap-4 rounded-2xl p-5">
          <DialogTitle>{t('outback.voice.active', 'Voice is still on')}</DialogTitle>
          <DialogDescription>
            {t('outback.voice.endFirst', 'End voice in this conversation before changing sessions.')}
          </DialogDescription>
          <Button onClick={() => setBlocked(false)}>{t('outback.voice.return', 'Back to conversation')}</Button>
        </DialogContent>
      </Dialog>
      <div ref={voice} className="flex max-w-full shrink-0 items-center gap-[inherit] empty:hidden">
        {sessionId ? (
          !opening && (
            <PluginSurface key={sessionId} slot="outback.voice" sessionId={sessionId} outbackVoiceMode={voiceMode} />
          )
        ) : (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                data-voice-phase="idle"
                aria-label={t('outback.voice.title', 'Hands-free voice')}
                className="size-11 rounded-full bg-po-selected p-0 text-po-on-selected transition-colors hover:brightness-110 active:scale-95 sm:size-12"
              >
                <AudioLinesIcon aria-hidden className="size-6" />
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="center" className="w-80 max-w-[calc(100vw-24px)] rounded-2xl p-3">
              <div className="flex items-center justify-between border-b border-po-border pb-2">
                <div>
                  <p className="text-xs text-po-dim">{t('outback.voice.none', 'No session selected')}</p>
                  <h2 className="font-semibold">{t('outback.voice.title', 'Hands-free voice')}</h2>
                </div>
                <PopoverClose asChild>
                  <Button variant="ghost" aria-label={t('outback.voice.close', 'Close')}>
                    <CloseIcon aria-hidden />
                  </Button>
                </PopoverClose>
              </div>
              {(
                [
                  ['daily', t('outback.voice.daily', 'Daily Work'), t('outback.voice.pause', 'Send after a pause')],
                  ['live', t('outback.voice.live', 'Live'), t('outback.voice.realtime', 'Talk in real time')],
                ] as const
              ).map(([mode, label, detail]) => (
                <PopoverClose key={mode} asChild>
                  <Button
                    variant="ghost"
                    aria-label={label}
                    className="min-h-11 w-full justify-between px-1"
                    onClick={() => onVoice(mode)}
                  >
                    {label}
                    <span className="text-xs text-po-dim">{detail}</span>
                  </Button>
                </PopoverClose>
              ))}
            </PopoverContent>
          </Popover>
        )}
      </div>
      <Popover open={appsOpen} onOpenChange={setAppsOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            aria-label={appsLabel}
            title={appsLabel}
            className="h-11 shrink-0 gap-1 rounded-full px-2 text-po-hi hover:bg-po-deep/70"
          >
            <GridIcon aria-hidden />
            <ChevronRightIcon aria-hidden className={appsOpen ? 'size-3 rotate-90' : 'size-3'} />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          aria-label={appsLabel}
          data-outback-apps=""
          className="max-h-[var(--radix-popover-content-available-height)] w-64 max-w-[calc(100vw-24px)] overflow-y-auto rounded-2xl bg-po-panel/95 p-2 text-po-hi backdrop-blur-2xl [&_div]:p-0! [&_button]:min-h-11 [&_button]:w-full [&_button]:justify-start [&_button]:text-left"
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('button, a')) setAppsOpen(false);
          }}
        >
          <PluginSurface slot={HOST_SLOTS.rail} sessionId={null} />
        </PopoverContent>
      </Popover>
      {items.map(([label, action, Icon]) => {
        const primary = label === 'New session';
        return (
          <Button
            variant="ghost"
            key={label}
            className={
              primary
                ? 'shrink-0 rounded-full bg-po-selected text-po-on-selected transition-colors hover:brightness-110 active:scale-95'
                : 'shrink-0 rounded-full text-po-hi transition-colors hover:bg-po-deep/70 active:scale-95'
            }
            aria-label={label}
            title={label}
            onClick={action}
            disabled={!action}
            data-studio-home={label === 'Home' || undefined}
            data-studio-crew={label === 'Sessions' || undefined}
            style={{
              width: 'clamp(38px, 9vw, 42px)',
              height: 'clamp(38px, 9vw, 42px)',
              padding: 0,
            }}
          >
            <Icon aria-hidden />
          </Button>
        );
      })}
    </nav>
  );
}
