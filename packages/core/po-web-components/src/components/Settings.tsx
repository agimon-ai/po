import { Slot } from 'radix-ui';
import { createContext, useContext, useId, type ComponentProps, type ReactNode } from 'react';

import { cn } from '../lib/cn';
import { Panel, type PanelProps } from './Panel';

/**
 * The parts every settings page is built from, so pages differ in what they
 * say and not in how they are laid out.
 *
 * A page is a header (title, description, optional trailing status) followed by
 * sections. A section is a short header and its content, usually a card of
 * rows. A row is a label and description on the left and its control on the
 * right, wrapping under on a narrow screen.
 *
 * Titles are written in sentence case. A label that arrives lowercase, such as
 * a plugin's, is raised by `first-letter:uppercase` rather than rewritten.
 */

export function SettingsPage({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="settings-page" className={cn('flex min-w-0 flex-col gap-10', className)} {...props} />;
}

export function SettingsHeader({ className, ...props }: ComponentProps<'header'>) {
  return <header data-slot="settings-header" className={cn('flex min-w-0 flex-col gap-2', className)} {...props} />;
}

export function SettingsTitle({ className, children, ...props }: ComponentProps<'h2'>) {
  return (
    <h2
      data-slot="settings-title"
      className={cn('text-2xl font-semibold text-po-hi first-letter:uppercase', className)}
      {...props}
    >
      {children}
    </h2>
  );
}

export function SettingsDescription({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      data-slot="settings-description"
      className={cn('max-w-[60ch] text-base leading-relaxed text-po-dim first-letter:uppercase', className)}
      {...props}
    />
  );
}

/** Lets a section's title name the section for assistive tech without the page passing ids around. */
const SectionIdContext = createContext<string | undefined>(undefined);

export function SettingsSection({ className, ...props }: ComponentProps<'section'>) {
  const id = useId();
  return (
    <SectionIdContext.Provider value={id}>
      <section
        data-slot="settings-section"
        aria-labelledby={id}
        className={cn('flex min-w-0 flex-col gap-4', className)}
        {...props}
      />
    </SectionIdContext.Provider>
  );
}

/** The title and description on the left, anything else (a count, a link) trailing on the right. */
export function SettingsSectionHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="settings-section-header"
      className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-x-4 gap-y-1', className)}
      {...props}
    />
  );
}

export function SettingsSectionTitle({ className, children, ...props }: ComponentProps<'h3'>) {
  const id = useContext(SectionIdContext);
  return (
    <h3
      data-slot="settings-section-title"
      id={id}
      className={cn('text-lg font-semibold text-po-hi first-letter:uppercase', className)}
      {...props}
    >
      {children}
    </h3>
  );
}

export function SettingsSectionDescription({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      data-slot="settings-section-description"
      className={cn(
        'col-span-full row-start-2 max-w-[60ch] text-sm leading-relaxed text-po-dim first-letter:uppercase',
        className,
      )}
      {...props}
    />
  );
}

/** A rounded panel whose children are separated by hairlines; pass `asChild` with a `<ul>` for a list of rows. */
export function SettingsCard({ className, ...props }: PanelProps) {
  return (
    <Panel
      data-slot="settings-card"
      className={cn('flex min-w-0 flex-col divide-y divide-po-border-soft rounded-lg', className)}
      {...props}
    />
  );
}

/**
 * One setting: a `SettingsRowText` and its control. Pass `asChild` with an `<li>` inside a list card.
 *
 * `changed` marks a value the reader set on this page with a jade edge, the
 * one quiet signal that it differs from what it would otherwise be. The
 * default state carries no marker and no badge: silence means default.
 */
export function SettingsRow({
  className,
  asChild = false,
  changed = false,
  ...props
}: ComponentProps<'div'> & { asChild?: boolean; changed?: boolean }) {
  const Component = asChild ? Slot.Root : 'div';
  return (
    <Component
      data-slot="settings-row"
      data-changed={changed || undefined}
      className={cn(
        'relative flex min-w-0 flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4',
        changed && 'before:absolute before:inset-y-4 before:left-0 before:w-0.5 before:rounded-r before:bg-po-green',
        className,
      )}
      {...props}
    />
  );
}

/**
 * A form field as a row: its label and hint on the left, the control on the
 * right, wrapping under on a narrow screen. The label is a real `<label>`
 * pointing at `id`, so the control needs that id.
 */
export function SettingsField({
  id,
  label,
  description,
  children,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'id'> & { id: string; label: ReactNode; description?: ReactNode }) {
  return (
    <SettingsRow className={className} {...props}>
      <SettingsRowText>
        <SettingsRowTitle>
          <label htmlFor={id}>{label}</label>
        </SettingsRowTitle>
        {description === undefined ? null : <SettingsRowDescription>{description}</SettingsRowDescription>}
      </SettingsRowText>
      <div data-slot="settings-field-control" className="w-full sm:w-72 [&>*]:w-full">
        {children}
      </div>
    </SettingsRow>
  );
}

export function SettingsRowText({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div data-slot="settings-row-text" className={cn('flex min-w-0 flex-1 flex-col gap-0.5', className)} {...props} />
  );
}

export function SettingsRowTitle({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="settings-row-title"
      className={cn('block text-base font-medium text-po-hi first-letter:uppercase', className)}
      {...props}
    />
  );
}

export function SettingsRowDescription({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="settings-row-description"
      className={cn('block text-sm leading-relaxed text-po-dim first-letter:uppercase', className)}
      {...props}
    />
  );
}

/** A quiet line under a section or page: where a value is saved, what a choice implies. */
export function SettingsNote({ className, ...props }: ComponentProps<'p'>) {
  return <p data-slot="settings-note" className={cn('text-sm leading-relaxed text-po-dim', className)} {...props} />;
}

/** The buttons that act on a section, primary first. */
export function SettingsActions({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="settings-actions" className={cn('flex flex-wrap items-center gap-2', className)} {...props} />;
}
