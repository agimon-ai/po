import { PO_REGIONS } from '@agimon-ai/po-core/web';
import {
  BellIcon,
  Button,
  GearIcon,
  HomeIcon,
  PlusIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  TargetIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';

import type { CameraAction } from '../_domain/pov';

interface Props {
  recovery?: boolean;
  onSettings?: () => void;
  requests: number;
  chatting: boolean;
  onHome: () => void;
  onCrew: () => void;
  onNew?: () => void;
  onCamera: (action: CameraAction) => void;
  onTools: () => void;
  onMore: () => void;
}
const button =
  'size-10 min-h-10 min-w-10 rounded-full border border-po-border/80 bg-po-panel/88 p-0 text-po-hi shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_6px_20px_rgba(10,12,18,0.26)] backdrop-blur-xl transition-all duration-150 hover:bg-po-deep/90 hover:border-po-border active:scale-95 focus-visible:outline-2 focus-visible:outline-po-selected [&_svg]:size-4.5';
const dockItem =
  'size-10 min-h-10 min-w-10 rounded-full border border-transparent bg-transparent p-0 text-po-text transition-all duration-150 hover:bg-po-deep/75 hover:text-po-hi active:scale-95 focus-visible:outline-2 focus-visible:outline-po-selected [&_svg]:size-4.5';
export function CampBar({
  requests,
  recovery,
  onSettings,
  chatting,
  onHome,
  onCrew,
  onNew,
  onCamera,
  onTools,
  onMore,
}: Props) {
  return (
    <>
      <header
        data-po-region={PO_REGIONS.header}
        className="pointer-events-none absolute inset-x-4 top-4 z-10 flex items-center justify-between gap-2 [&_button]:pointer-events-auto"
      >
        <div>
          {chatting && (
            <Button data-studio-home variant="ghost" aria-label="Home" title="Home" className={button} onClick={onHome}>
              <HomeIcon aria-hidden />
            </Button>
          )}
        </div>
        {requests > 0 && (
          <Button
            variant="ghost"
            className="min-h-10 gap-2 rounded-full border border-po-edge-magenta bg-po-panel/92 px-3.5 text-xs font-semibold text-po-hi shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_6px_20px_rgba(10,12,18,0.26)] backdrop-blur-xl transition-all hover:bg-po-deep/92 active:scale-95"
            onClick={onHome}
          >
            <span className="grid size-4.5 place-items-center rounded-full bg-po-magenta text-[10px] font-bold text-po-bg">
              {requests}
            </span>
            <span aria-live="polite">
              {requests} {requests === 1 ? 'request' : 'requests'}
            </span>
          </Button>
        )}
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" aria-label="Camera" title="Camera" className={button}>
              <TargetIcon aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            aria-label="Camera"
            side="bottom"
            className="grid max-h-[65dvh] grid-cols-2 gap-1 overflow-auto bg-po-panel p-2"
          >
            {(
              [
                ['left', 'Orbit left', '←'],
                ['right', 'Orbit right', '→'],
                ['in', 'Zoom in', '+'],
                ['out', 'Zoom out', '−'],
                ['reset', 'Reset', 'R'],
              ] as const
            ).map(([action, label, key]) => (
              <Button variant="ghost" key={action} className="min-h-11" onClick={() => onCamera(action)}>
                {label} <kbd>{key}</kbd>
              </Button>
            ))}
          </PopoverContent>
        </Popover>
      </header>
      {chatting && recovery && (
        <nav
          aria-label="Recovery"
          className="absolute inset-x-0 top-40 z-40 mx-auto flex w-fit rounded-2xl bg-po-panel p-1"
        >
          <Button variant="ghost" className={button} data-studio-crew onClick={onCrew}>
            Crew
          </Button>
          <Button variant="ghost" className={button} onClick={onTools}>
            Tools
          </Button>
          <Button variant="ghost" className={button} onClick={onSettings}>
            Settings
          </Button>
        </nav>
      )}
      {!chatting && (
        <nav
          aria-label="Camp"
          data-po-region={PO_REGIONS.controls}
          className="absolute bottom-[max(16px,env(safe-area-inset-bottom))] left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-po-border/80 bg-po-panel/92 px-2 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.09),0_12px_36px_rgba(8,10,16,0.36)] backdrop-blur-2xl"
        >
          <Button variant="ghost" className={dockItem} data-studio-home aria-label="Home" title="Home" onClick={onHome}>
            <HomeIcon aria-hidden />
          </Button>
          <Button
            variant="ghost"
            className={dockItem}
            data-studio-crew
            aria-label="Crew"
            title="Sessions"
            onClick={onCrew}
          >
            <UsersIcon aria-hidden />
          </Button>
          <Button
            variant="ghost"
            className="size-10 min-h-10 min-w-10 rounded-full bg-po-selected p-0 text-po-on-selected transition-colors duration-150 hover:brightness-110 active:scale-95 focus-visible:outline-2 focus-visible:outline-po-selected disabled:opacity-45 [&_svg]:size-5"
            disabled={!onNew}
            aria-label="New session"
            title="New session"
            onClick={onNew}
          >
            <PlusIcon aria-hidden />
          </Button>
          <Button variant="ghost" className={dockItem} aria-label="Tools" title="Activity and tools" onClick={onTools}>
            <BellIcon aria-hidden />
          </Button>
          <Button
            variant="ghost"
            className={dockItem}
            data-studio-more
            aria-label="Settings and more"
            title="Settings and more"
            onClick={onMore}
          >
            <GearIcon aria-hidden />
          </Button>
        </nav>
      )}
    </>
  );
}
