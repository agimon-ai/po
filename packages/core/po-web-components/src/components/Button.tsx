import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';
import { Spinner } from './Spinner';

export const buttonVariants = cva(
  'inline-flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-[color,background-color,border-color,filter] outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary: 'bg-po-selected font-semibold text-po-on-selected hover:brightness-110',
        /** Rose: the caring second choice (review, adjust a preference), never urgency. */
        secondary:
          'border border-po-edge-magenta bg-po-tint-magenta font-semibold text-po-magenta hover:brightness-110',
        outline: 'border border-po-border text-po-dim hover:border-po-green/50 hover:text-po-hi',
        ghost: 'text-po-dim hover:bg-po-panel hover:text-po-hi',
        subtle: 'bg-po-panel text-po-dim hover:bg-po-deep hover:text-po-hi',
        danger: 'bg-po-red font-semibold text-po-rail hover:brightness-110',
        'danger-outline': 'border border-po-edge-red bg-po-tint-red font-semibold text-po-red hover:brightness-110',
        success: 'bg-po-green font-semibold text-po-rail hover:brightness-110',
        link: 'text-po-blue hover:underline',
      },
      size: {
        xs: 'h-6 rounded px-1.5 text-sm',
        sm: 'h-7 px-2.5 text-sm',
        md: 'h-8 px-3 text-base',
        lg: 'h-9 px-3.5 text-base',
        icon: 'h-6 w-6 rounded p-0',
        'icon-md': 'h-8 w-8 p-0',
        /**
         * A whole card that is one click target: a session in the rail, a run
         * in a panel. It keeps the button's focus ring and cursor and gives up
         * the button's single-line box, which is what a card-shaped <button>
         * would otherwise have to restate.
         */
        card: 'h-auto w-full flex-col items-stretch justify-start gap-1 px-[11px] py-2.5 text-left whitespace-normal',
      },
    },
    defaultVariants: { variant: 'outline', size: 'md' },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>;

export interface ButtonProps extends ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  /** Render the child element instead of a <button>, passing the classes down (shadcn's asChild). */
  asChild?: boolean;
  /**
   * Work is in flight: the button shows a spinner and stops accepting clicks.
   * Ignored under asChild, where the child owns its own content.
   */
  loading?: boolean;
  /** What the spinner announces while loading; omit it and the wait is silent. */
  loadingLabel?: string;
}

/** The one button: every variant is a theme token, so it recolours with the theme. */
export function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  loadingLabel,
  disabled,
  type,
  children,
  ...props
}: ButtonProps) {
  const Component = asChild ? Slot.Root : 'button';
  const busy = !asChild && loading;
  return (
    <Component
      data-slot="button"
      type={asChild ? undefined : (type ?? 'button')}
      aria-busy={busy ? true : undefined}
      disabled={asChild ? undefined : (disabled ?? busy)}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {/* Slot takes exactly one child, so asChild hands its element straight through. */}
      {asChild ? (
        children
      ) : (
        <>
          {busy ? <Spinner label={loadingLabel} /> : null}
          {children}
        </>
      )}
    </Component>
  );
}
