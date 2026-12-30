import { useT } from '@agimon-ai/po-core/web';
import { Dialog as SheetPrimitive } from 'radix-ui';
import { createContext, type ComponentProps, useContext } from 'react';

import { CloseIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { Button } from './Button';

const SheetOpenChangeContext = createContext<((open: boolean) => void) | undefined>(undefined);

/**
 * A panel on Radix's Dialog: an overlay that slides in from a side or bottom edge,
 * with the focus trap, Escape, outside click and scroll lock a dialog has.
 *
 * It is the Dialog for content that reads as a panel or sheet rather than a centered
 * form: a detail view or settings sheet over what the reader was looking at, without
 * taking layout width from the surface underneath it.
 */
export function Sheet(props: ComponentProps<typeof SheetPrimitive.Root>) {
  const onOpenChange = props.onOpenChange === undefined ? undefined : (open: boolean) => props.onOpenChange?.(open);
  return (
    <SheetOpenChangeContext.Provider value={onOpenChange}>
      <SheetPrimitive.Root data-slot="sheet" {...props} onOpenChange={onOpenChange} />
    </SheetOpenChangeContext.Provider>
  );
}

export function SheetTrigger(props: ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

export function SheetClose(props: ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

export function SheetOverlay({
  className,
  onPointerDownCapture,
  ...props
}: ComponentProps<typeof SheetPrimitive.Overlay>) {
  const onOpenChange = useContext(SheetOpenChangeContext);
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn('fixed inset-0 z-40 bg-po-deep/70 data-[state=open]:animate-po-fade', className)}
      onPointerDownCapture={(event) => {
        onPointerDownCapture?.(event);
        if (event.defaultPrevented || onOpenChange === undefined) return;
        const sheetContent = event.currentTarget.nextElementSibling;
        const openSelectTrigger = sheetContent?.querySelector('[data-slot="select-trigger"][data-state="open"]');
        if (openSelectTrigger === null || openSelectTrigger === undefined) return;
        // An open Select disables pointer events on the sheet; an inside press falls through to this overlay.
        const bounds = sheetContent?.getBoundingClientRect();
        if (
          bounds &&
          event.clientX >= bounds.left &&
          event.clientX <= bounds.right &&
          event.clientY >= bounds.top &&
          event.clientY <= bounds.bottom
        )
          return;

        // Radix's parent outside listener can lag one render behind a nested
        // modal Select. Own this backdrop press so the complete stack closes.
        event.stopPropagation();
        onOpenChange(false);
      }}
      {...props}
    />
  );
}

const SIDE_POSITION = {
  right: 'inset-y-0 right-0 max-w-[calc(100vw-24px)] border-l data-[state=open]:animate-po-slide-right',
  left: 'inset-y-0 left-0 max-w-[calc(100vw-24px)] border-r data-[state=open]:animate-po-slide-left',
  bottom:
    'inset-x-0 bottom-0 mx-auto w-full max-w-2xl max-h-[min(85dvh,680px)] rounded-t-lg border-x border-t border-b-0 data-[state=open]:animate-po-slide-up',
} as const;

export interface SheetContentProps extends ComponentProps<typeof SheetPrimitive.Content> {
  /** Which edge it comes from. */
  side?: 'right' | 'left' | 'bottom';
  /** Width preset for left/right sheets; ignored when `side="bottom"`. `className` may still override. */
  width?: 'sm' | 'md' | 'lg';
  /** Portal mount target; defaults to `document.body`. */
  container?: HTMLElement | null;
  /** Pair with Sheet modal={false} for a window-local, non-blocking portal. */
  contained?: boolean;
}

const CONTENT_WIDTH = { sm: 'w-[360px]', md: 'w-[440px]', lg: 'w-[560px]' } as const;

// Radix dispatches Escape to the highest layer in the document, even when
// focus belongs to another window. Only that routing cancellation may be
// ignored by the contained sheet that actually receives the key.
const redirectedEscapes = new WeakSet<KeyboardEvent>();

export function SheetContent({
  className,
  children,
  side = 'right',
  width = 'md',
  container,
  contained = false,
  ...props
}: SheetContentProps) {
  const change = useContext(SheetOpenChangeContext);
  if (contained && !container) return null;
  return (
    <SheetPrimitive.Portal container={container}>
      {contained ? (
        <div
          data-slot="sheet-overlay"
          aria-hidden
          className="absolute inset-0 z-40 bg-po-deep/70"
          onPointerDown={() => change?.(false)}
        />
      ) : (
        <SheetOverlay />
      )}
      <SheetPrimitive.Content
        onInteractOutside={contained ? (event) => event.preventDefault() : undefined}
        onEscapeKeyDown={
          contained
            ? (event) => {
                if (!event.defaultPrevented && !container?.contains(event.target as Node)) {
                  redirectedEscapes.add(event);
                  event.preventDefault();
                }
              }
            : undefined
        }
        onKeyDown={
          contained
            ? (event) => {
                if (
                  event.key === 'Escape' &&
                  (!event.defaultPrevented || redirectedEscapes.delete(event.nativeEvent))
                ) {
                  event.stopPropagation();
                  change?.(false);
                }
              }
            : undefined
        }
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          'fixed z-50 flex flex-col overflow-hidden border-po-border bg-po-rail shadow-2xl outline-none',
          SIDE_POSITION[side],
          side === 'bottom' ? undefined : CONTENT_WIDTH[width],
          contained && 'absolute max-w-full',
          className,
        )}
        {...props}
      >
        {side === 'bottom' ? (
          <div data-slot="sheet-handle" className="flex shrink-0 justify-center bg-po-rail pt-2.5 pb-1">
            <span aria-hidden="true" className="h-1 w-10 rounded-full bg-po-border" />
          </div>
        ) : null}
        {children}
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}

export interface SheetHeaderProps extends ComponentProps<'div'> {
  /** Show the close control at the right of the strip. On by default: a sheet is dismissed, not answered. */
  dismissible?: boolean;
  /** What the close control announces. */
  closeLabel?: string;
}

export function SheetHeader({ className, dismissible = true, closeLabel, children, ...props }: SheetHeaderProps) {
  const t = useT();
  return (
    <div
      data-slot="sheet-header"
      className={cn('flex h-11 min-w-0 shrink-0 items-center gap-2.5 border-b border-po-border px-4', className)}
      {...props}
    >
      {children}
      {dismissible ? (
        <SheetPrimitive.Close asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={closeLabel ?? t('webComponents.dialog.close', 'close')}
            className="ml-auto text-po-faint hover:text-po-hi"
          >
            <CloseIcon className="h-3 w-3" />
          </Button>
        </SheetPrimitive.Close>
      ) : null}
    </div>
  );
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('truncate text-lg font-semibold text-po-hi', className)}
      {...props}
    />
  );
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('text-sm leading-relaxed text-po-dim', className)}
      {...props}
    />
  );
}

export function SheetBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-body"
      className={cn('flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3', className)}
      {...props}
    />
  );
}

export function SheetFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn(
        'flex min-h-[34px] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-po-border-soft bg-po-deep px-4 py-1.5',
        className,
      )}
      {...props}
    />
  );
}
