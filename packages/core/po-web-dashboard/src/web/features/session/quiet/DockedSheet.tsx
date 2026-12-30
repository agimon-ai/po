import { useT } from '@agimon-ai/po-core/web';
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useState } from 'react';

const KEY_STEP = 16;

type Placement = 'viewport' | 'docked' | 'modal';

const OUTER: Record<Placement, string> = {
  viewport: 'max-md:absolute max-md:[--po-backdrop-wash:100%] max-md:inset-y-0 max-md:z-30',
  docked: '',
  modal: 'absolute inset-y-0 z-30 [--po-backdrop-wash:100%] shadow-2xl',
};
const OPEN: Record<Placement, string> = {
  viewport: 'max-md:w-full md:w-(--sheet-width)',
  docked: 'w-(--sheet-width)',
  modal: 'w-full',
};
const INNER: Record<Placement, string> = {
  viewport: 'max-md:w-screen md:w-(--sheet-width)',
  docked: 'w-(--sheet-width)',
  modal: 'w-full',
};

/**
 * A side sheet docked beside the main column: it narrows the column instead of covering it (on a phone it
 * slides over), its inner edge resizes, and it stays mounted so opening and closing slide its width.
 */
export function DockedSheet({
  side,
  open,
  label,
  defaultWidth,
  minWidth,
  maxWidth,
  testId,
  region,
  fixed = false,
  presentation,
  children,
}: {
  side: 'left' | 'right';
  open: boolean;
  label: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  testId?: string;
  /** The `data-po-region` name a person's own CSS targets, and the surface a backdrop shows through. */
  region?: 'rail' | 'activity' | 'settings';
  /** Content that sizes and edges itself: no resize handle and no border of the sheet's own. */
  fixed?: boolean;
  /**
   * `modal` slides over its container at full width whatever the viewport, for a narrow window inside a wide
   * screen; `docked` always narrows the column. Unset follows the viewport: docked from md, over it below.
   */
  presentation?: 'docked' | 'modal';
  children: ReactNode;
}) {
  const t = useT();
  // ponytail: the width lives for the page only; persist it per person if it should survive a reload.
  const [width, setWidth] = useState(defaultWidth);
  const [resizing, setResizing] = useState(false);
  // Content mounts on first open, then stays so closing can slide it out.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const clamp = (next: number): number => Math.round(Math.min(maxWidth, Math.max(minWidth, next)));
  // Dragging toward the column grows the sheet: leftwards for a right sheet, rightwards for a left one.
  const grow = side === 'right' ? -1 : 1;

  const startResize = (event: PointerEvent<HTMLDivElement>): void => {
    const handle = event.currentTarget;
    const startX = event.clientX;
    handle.setPointerCapture(event.pointerId);
    setResizing(true);
    const move = (next: globalThis.PointerEvent): void => setWidth(clamp(width + grow * (next.clientX - startX)));
    const end = (): void => {
      setResizing(false);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };
  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (direction === 0) return;
    event.preventDefault();
    setWidth(clamp(width + grow * direction * KEY_STEP));
  };

  return (
    <aside
      aria-label={label}
      aria-hidden={!open}
      inert={!open}
      data-testid={testId}
      data-open={open}
      data-presentation={presentation ?? 'viewport'}
      data-po-region={region}
      style={{ '--sheet-width': `${width}px` } as CSSProperties}
      className={`relative flex shrink-0 flex-col overflow-hidden bg-po-bg motion-reduce:transition-none ${OUTER[presentation ?? 'viewport']} ${
        side === 'right' ? 'items-end max-md:right-0' : 'items-start max-md:left-0'
      } ${presentation === 'modal' ? (side === 'right' ? 'right-0' : 'left-0') : ''} ${resizing ? '' : 'transition-[width] duration-200 ease-out'} ${open ? OPEN[presentation ?? 'viewport'] : 'w-0'}`}
    >
      {/* Fixed width and pinned to the outer edge, so the content slides in with the sheet instead of reflowing. */}
      <div
        className={`relative flex h-full shrink-0 flex-col border-po-border-soft ${INNER[presentation ?? 'viewport']} ${
          fixed ? '' : side === 'right' ? 'border-l' : 'border-r'
        }`}
      >
        {fixed ? null : (
          <div
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a focusable separator is the ARIA window splitter; an hr cannot take focus or be dragged.
            role="separator"
            aria-orientation="vertical"
            aria-label={t('webDashboard.quiet.sheet.resize', 'Resize {label}', { label: label.toLowerCase() })}
            aria-valuenow={width}
            aria-valuemin={minWidth}
            aria-valuemax={maxWidth}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={resizeByKey}
            className={`absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none outline-none hover:bg-po-blue/20 focus-visible:bg-po-blue/30 ${presentation === 'modal' ? 'hidden' : presentation === 'docked' ? '' : 'max-md:hidden'} ${
              side === 'right' ? 'left-0' : 'right-0'
            }`}
          />
        )}
        {opened ? children : null}
      </div>
    </aside>
  );
}
