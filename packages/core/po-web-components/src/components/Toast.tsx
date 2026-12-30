import { useT } from '@agimon-ai/po-core/web';
import { cva, type VariantProps } from 'class-variance-authority';
import { Toast as ToastPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';

import { CloseIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import type { StatusTone } from '../types/tone';

/**
 * A transient notice. Radix owns the part that is easy to get wrong: it
 * announces through a live region, pauses its timer on hover and on window
 * blur, and restores focus when it leaves. Mount one ToastProvider and one
 * ToastViewport per page.
 */
export function ToastProvider(props: ComponentProps<typeof ToastPrimitive.Provider>) {
  return <ToastPrimitive.Provider {...props} />;
}

export function ToastViewport({ className, ...props }: ComponentProps<typeof ToastPrimitive.Viewport>) {
  return (
    <ToastPrimitive.Viewport
      data-slot="toast-viewport"
      className={cn('fixed right-4 bottom-4 z-50 flex w-[360px] max-w-full flex-col gap-2 outline-none', className)}
      {...props}
    />
  );
}

export const toastVariants = cva(
  'flex items-start gap-3 rounded-md border bg-po-panel px-3 py-2.5 shadow-2xl data-[state=open]:animate-po-rise',
  {
    variants: {
      tone: {
        neutral: 'border-po-border',
        running: 'border-po-edge-yellow',
        ok: 'border-po-edge-green',
        error: 'border-po-edge-red',
        info: 'border-po-edge-blue',
        accent: 'border-po-edge-magenta',
      } satisfies Record<StatusTone, string>,
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export interface ToastProps extends ComponentProps<typeof ToastPrimitive.Root>, VariantProps<typeof toastVariants> {}

export function Toast({ className, tone, ...props }: ToastProps) {
  return <ToastPrimitive.Root data-slot="toast" className={cn(toastVariants({ tone }), className)} {...props} />;
}

export function ToastTitle({ className, ...props }: ComponentProps<typeof ToastPrimitive.Title>) {
  return (
    <ToastPrimitive.Title
      data-slot="toast-title"
      className={cn('text-base font-semibold text-po-hi', className)}
      {...props}
    />
  );
}

export function ToastDescription({ className, ...props }: ComponentProps<typeof ToastPrimitive.Description>) {
  return (
    <ToastPrimitive.Description
      data-slot="toast-description"
      className={cn('text-sm leading-relaxed text-po-dim', className)}
      {...props}
    />
  );
}

export function ToastAction(props: ComponentProps<typeof ToastPrimitive.Action>) {
  return <ToastPrimitive.Action data-slot="toast-action" {...props} />;
}

export function ToastClose({ className, ...props }: ComponentProps<typeof ToastPrimitive.Close>) {
  const t = useT();
  return (
    <ToastPrimitive.Close
      data-slot="toast-close"
      aria-label={t('webComponents.toast.dismiss', 'dismiss')}
      className={cn(
        'inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-po-faint transition-colors hover:text-po-hi',
        className,
      )}
      {...props}
    >
      <CloseIcon className="h-3 w-3" />
    </ToastPrimitive.Close>
  );
}
