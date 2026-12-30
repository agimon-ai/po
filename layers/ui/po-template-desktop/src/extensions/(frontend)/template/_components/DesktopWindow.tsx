import { createBrowserCallback, useT } from '@agimon-ai/po-core/web';
import {
  AppWindowIcon,
  CloseIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ShrinkIcon,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@agimon-ai/po-web-components';
import {
  Suspense,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { resizeRect, snapZoneAt, zoneRect, type Rect, type SnapZone } from '../_lib/windowLayout';

/** One frosted material for every floating surface, so the desktop reads as one system. */
export const GLASS = 'bg-po-panel/75 backdrop-blur-2xl ring-1 ring-po-border-soft';

/** The smallest window, in pixels; converted to percent of the desktop at the moment of resizing. */
const MIN_SIZE = [360, 240] as const;

export function place(rect: Rect): CSSProperties {
  return { left: `${rect[0]}%`, top: `${rect[1]}%`, width: `${rect[2]}%`, height: `${rect[3]}%` };
}

type Translate = ReturnType<typeof useT>;

const snaps = (t: Translate): readonly [SnapZone, string][] => [
  ['left', t('templateDesktop.window.snapLeft', 'Snap to left half')],
  ['right', t('templateDesktop.window.snapRight', 'Snap to right half')],
  ['top-left', t('templateDesktop.window.snapTopLeft', 'Snap to top left')],
  ['top-right', t('templateDesktop.window.snapTopRight', 'Snap to top right')],
  ['bottom-left', t('templateDesktop.window.snapBottomLeft', 'Snap to bottom left')],
  ['bottom-right', t('templateDesktop.window.snapBottomRight', 'Snap to bottom right')],
];

function Control({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-window-control
          onClick={onClick}
          className="grid size-6 place-items-center rounded-full text-po-dim hover:bg-po-rail hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export interface DesktopWindowProps {
  title: string;
  subtitle?: string;
  rect: Rect;
  /** Back-to-front position, drawn as the stacking order. */
  layer: number;
  focused: boolean;
  /** Minimised windows stay mounted, so a transcript keeps its place, but are not drawn. */
  minimized: boolean;
  maximized: boolean;
  /** Wholly behind another window: its body is frozen like a minimised one, as nothing of it shows. */
  covered?: boolean;
  /** Where it sits in its stack: the top drops a step so the ones under it peek out above. */
  stacked: 'alone' | 'top' | 'under';
  /** Phone width: every window fills the desktop and nothing drags. */
  narrow: boolean;
  /** The desktop's size in pixels, for turning pointer moves into percent. */
  desktop: { width: number; height: number };
  /** Tags the title bar for a person's own package, on the focused session's window. */
  headerRegion?: 'header';
  testId?: string;
  onFocus: () => void;
  onClose: () => void;
  onRename?: () => void;
  onGroups?: () => void;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onPlace: (rect: Rect) => void;
  onResetPlace: () => void;
  onSnapPreview: (rect: Rect | null) => void;
  /** A drag or resize starts (true) or ends (false), so covered windows can show while one moves. */
  onGesture?: (active: boolean) => void;
  children: ReactNode;
}

type Gesture =
  | { kind: 'move'; x: number; y: number; start: Rect; zone: SnapZone | null }
  | { kind: 'resize'; edge: 'e' | 's' | 'se'; x: number; y: number; start: Rect };

/**
 * A floating window: drag it by the title, resize it from the right and bottom edges, snap it by
 * dropping it on an edge or from the title's menu. The live position stays local while the
 * pointer moves; only the final place goes back to the layout.
 */
export function DesktopWindow({
  title,
  subtitle,
  rect,
  layer,
  focused,
  minimized,
  maximized,
  covered = false,
  stacked,
  narrow,
  desktop,
  headerRegion,
  testId,
  onFocus,
  onClose,
  onRename,
  onGroups,
  onMinimize,
  onToggleMaximize,
  onPlace,
  onResetPlace,
  onSnapPreview,
  onGesture,
  children,
}: DesktopWindowProps) {
  const t = useT();
  const restoreLabel = maximized
    ? t('templateDesktop.window.restore', 'Restore')
    : t('templateDesktop.window.maximise', 'Maximise');
  const gesture = useRef<Gesture | null>(null);
  const [live, setLive] = useState<Rect | null>(null);
  const fixed = narrow || maximized;
  const shown = narrow ? ([0, 0, 100, 100] as const) : (live ?? rect);
  // A drag keeps the layout's place and slides by transform, so the window's content is not laid out again on
  // every pointer move. Resizing has to change the size, so only that path reflows.
  const base = live === null ? shown : ([rect[0], rect[1], live[2], live[3]] as const);
  const shift =
    live === null
      ? undefined
      : `translate(${((live[0] - rect[0]) * desktop.width) / 100}px, ${((live[1] - rect[1]) * desktop.height) / 100}px)`;
  const node = useRef<HTMLDivElement>(null);
  const drawn = useRef<Rect | null>(null);
  // A new place (snap, maximise, restack) glides from the old one on the compositor (FLIP), instead of
  // transitioning left, top, width and height, which lays the whole transcript out on every frame.
  useLayoutEffect(() => {
    const from = drawn.current;
    const to = shown;
    drawn.current = to;
    const element = node.current;
    if (live !== null || from === null || element === null || to.every((value, index) => value === from[index])) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // Transform origin is the top centre (origin-top), so line the two top centres up and scale from there.
    const dx = ((from[0] + from[2] / 2 - to[0] - to[2] / 2) * desktop.width) / 100;
    const dy = ((from[1] - to[1]) * desktop.height) / 100;
    element.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${from[2] / to[2]}, ${from[3] / to[3]})` },
        { transform: 'none' },
      ],
      { duration: 150, easing: 'ease-out' },
    );
  });
  const percent = (dx: number, dy: number): [number, number] => [
    (dx / Math.max(desktop.width, 1)) * 100,
    (dy / Math.max(desktop.height, 1)) * 100,
  ];

  const begin = (event: PointerEvent<HTMLElement>, next: Gesture): void => {
    if (event.button !== 0 || fixed) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    node.current?.getAnimations().forEach((animation) => animation.cancel());
    gesture.current = next;
    onGesture?.(true);
  };

  const move = (event: PointerEvent<HTMLElement>): void => {
    const current = gesture.current;
    if (current === null) return;
    const [dx, dy] = percent(event.clientX - current.x, event.clientY - current.y);
    if (current.kind === 'resize') {
      setLive(resizeRect(current.start, current.edge, dx, dy, percent(MIN_SIZE[0], MIN_SIZE[1])));
      return;
    }
    setLive([current.start[0] + dx, current.start[1] + dy, current.start[2], current.start[3]]);
    const bounds = event.currentTarget.closest('[data-desktop-surface]')?.getBoundingClientRect();
    const zone =
      bounds === undefined
        ? null
        : snapZoneAt(event.clientX - bounds.left, event.clientY - bounds.top, bounds.width, bounds.height);
    if (zone !== current.zone) {
      current.zone = zone;
      onSnapPreview(zone === null ? null : zoneRect(zone));
    }
  };

  const end = (): void => {
    const current = gesture.current;
    gesture.current = null;
    if (current === null) return;
    onGesture?.(false);
    if (current.kind === 'move' && current.zone !== null) onPlace(zoneRect(current.zone));
    else if (live !== null) onPlace(live);
    onSnapPreview(null);
    setLive(null);
  };

  const handles = fixed ? null : (
    <>
      {(['e', 's', 'se'] as const).map((edge) => (
        <span
          key={edge}
          aria-hidden
          onPointerDown={(event) =>
            begin(event, { kind: 'resize', edge, x: event.clientX, y: event.clientY, start: rect })
          }
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          className={
            edge === 'e'
              ? 'absolute inset-y-4 right-0 w-2 cursor-ew-resize touch-none'
              : edge === 's'
                ? 'absolute inset-x-4 bottom-0 h-2 cursor-ns-resize touch-none'
                : 'absolute right-0 bottom-0 size-4 cursor-nwse-resize touch-none'
          }
        />
      ))}
    </>
  );

  return (
    <div
      ref={node}
      data-testid={testId}
      style={{ ...place(base), transform: shift, zIndex: layer + 1 }}
      onPointerDownCapture={(event) => {
        // Minimise, maximise and close act on this window as it is. Focusing first would make a
        // read-only session the route's, and the route would bring back the window being closed.
        if ((event.target as HTMLElement).closest('[data-window-control]') !== null) return;
        onFocus();
      }}
      aria-hidden={minimized || undefined}
      className={`absolute origin-top p-1.5 ${minimized ? 'invisible' : ''} ${stacked === 'top' ? 'pt-5' : ''} ${stacked === 'under' ? 'scale-96' : ''}`}
    >
      <section
        aria-label={title}
        className={`relative flex h-full flex-col overflow-hidden rounded-2xl bg-po-panel/90 ring-1 backdrop-blur-2xl animate-po-pop ${
          focused ? 'shadow-2xl ring-po-border' : 'shadow-lg ring-po-border-soft'
        }`}
      >
        <header
          data-po-region={headerRegion}
          onPointerDown={(event) => {
            // Portalled menu events still bubble through this header, but must never start a drag.
            if ((event.target as HTMLElement).closest('button, [data-window-control]') !== null) return;
            begin(event, { kind: 'move', x: event.clientX, y: event.clientY, start: rect, zone: null });
          }}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onDoubleClick={(event) => {
            if ((event.target as HTMLElement).closest('button, [data-window-control]') === null && !narrow)
              onToggleMaximize();
          }}
          className={`grid h-11 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 select-none ${fixed ? '' : 'cursor-grab touch-none active:cursor-grabbing'}`}
        >
          <span />
          {/* The title opens the window menu, which is also how keyboard users snap. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('templateDesktop.window.menu', '{title} window menu', { title })}
                className="flex min-w-0 items-baseline gap-2 rounded-lg px-2.5 py-1 hover:bg-po-rail focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
              >
                <span
                  className={`truncate text-base first-letter:uppercase ${focused ? 'font-semibold text-po-hi' : 'font-medium text-po-dim'}`}
                >
                  {title}
                </span>
                {subtitle ? <span className="truncate text-sm text-po-dim max-md:hidden">{subtitle}</span> : null}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent data-window-control align="center" className="min-w-52">
              {onRename !== undefined || onGroups !== undefined ? (
                <>
                  {onRename === undefined ? null : (
                    <DropdownMenuItem onSelect={onRename}>
                      {t('templateDesktop.window.rename', 'Rename')}
                    </DropdownMenuItem>
                  )}
                  {onGroups === undefined ? null : (
                    <DropdownMenuItem onSelect={onGroups}>
                      {t('templateDesktop.window.groups', 'Groups')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                </>
              ) : null}
              {narrow ? null : (
                <>
                  <DropdownMenuItem onSelect={onToggleMaximize}>{restoreLabel}</DropdownMenuItem>
                  {snaps(t).map(([zone, label]) => (
                    <DropdownMenuItem key={zone} onSelect={() => onPlace(zoneRect(zone))}>
                      {label}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuItem onSelect={onResetPlace}>
                    {t('templateDesktop.window.resetPlace', 'Back to default place')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem onSelect={onMinimize}>
                {t('templateDesktop.window.minimise', 'Minimise')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onClose}>{t('templateDesktop.window.close', 'Close')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <span className={`flex justify-end gap-1 ${focused ? '' : 'opacity-60'}`}>
            <Control label={t('templateDesktop.window.minimise', 'Minimise')} onClick={onMinimize}>
              <span aria-hidden className="h-px w-2.5 bg-current" />
            </Control>
            {narrow ? null : (
              <Control label={restoreLabel} onClick={onToggleMaximize}>
                {maximized ? <ShrinkIcon className="size-3" /> : <AppWindowIcon className="size-3" />}
              </Control>
            )}
            <Control label={t('templateDesktop.window.close', 'Close')} onClick={onClose}>
              <CloseIcon className="size-3.5" />
            </Control>
          </span>
        </header>
        <Suspense fallback={null}>
          <Frozen frozen={minimized || covered}>
            <div className="@container flex min-h-0 flex-1 flex-col [--po-avatar-indent:3.5rem] [--po-col-width:clamp(896px,75%,1152px)]">
              {children}
            </div>
          </Frozen>
        </Suspense>
        {handles}
      </section>
    </div>
  );
}

const never = createBrowserCallback<never>().promise;

/**
 * Freezes a minimised body the way react-freeze does: suspending on a promise that never settles keeps the
 * subtree mounted (DOM, scroll and state stay) but hidden, and React skips its renders, so a streaming
 * transcript costs nothing until restore, which shows it at once instead of remounting it.
 */
function Frozen({ frozen, children }: { frozen: boolean; children: ReactNode }) {
  if (frozen) use(never);
  return children;
}
