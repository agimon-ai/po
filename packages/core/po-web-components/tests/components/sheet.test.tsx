import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  portalContainer: undefined as HTMLElement | null | undefined,
  overlayPointerDown: undefined as ((event: unknown) => void) | undefined,
}));

vi.mock('radix-ui', async (original) => {
  const actual = await original<typeof import('radix-ui')>();
  return {
    ...actual,
    Dialog: {
      ...actual.Dialog,
      Portal: ({ container, children }: { container?: HTMLElement | null; children?: ReactNode }) => {
        captured.portalContainer = container;
        return <>{children}</>;
      },
      Overlay: ({
        onPointerDownCapture,
        className,
        ...rest
      }: {
        onPointerDownCapture?: (event: unknown) => void;
        className?: string;
        [key: string]: unknown;
      }) => {
        captured.overlayPointerDown = onPointerDownCapture;
        return <div data-testid="mock-overlay" className={className} {...rest} />;
      },
      Content: ({
        children,
        className,
        ...rest
      }: {
        children?: ReactNode;
        className?: string;
        [key: string]: unknown;
      }) => (
        <div data-testid="mock-content" className={className} {...rest}>
          {children}
        </div>
      ),
    },
  };
});

import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '../../src/components/Sheet';

afterEach(() => {
  captured.portalContainer = undefined;
  captured.overlayPointerDown = undefined;
});

describe('sheet composition', () => {
  // Render the semantic sections directly: server rendering does not mount the portal.
  it('composes a titled, described panel with a labelled dismissal control', () => {
    const out = renderToStaticMarkup(
      <Sheet>
        <SheetHeader closeLabel="close details">
          <SheetTitle>File details</SheetTitle>
        </SheetHeader>
        <SheetBody className="custom-body" aria-label="details">
          <SheetDescription>Current file metadata</SheetDescription>
          Contents
        </SheetBody>
        <SheetFooter className="custom-footer">
          <SheetClose>Done</SheetClose>
        </SheetFooter>
      </Sheet>,
    );
    expect(out).toMatch(/<h2[^>]*data-slot="sheet-title"[^>]*>File details<\/h2>/);
    expect(out).toMatch(/<p[^>]*data-slot="sheet-description"[^>]*>Current file metadata<\/p>/);
    expect(out).toContain('aria-label="close details"');
    expect(out).toContain('data-slot="sheet-body"');
    expect(out).toContain('custom-body');
    expect(out).toContain('aria-label="details"');
    expect(out).toContain('custom-footer');
    expect(out).toMatch(/<button[^>]*data-slot="sheet-close"[^>]*>Done<\/button>/);
  });

  it('defaults to an accessible close control and lets the caller omit it', () => {
    expect(
      renderToStaticMarkup(
        <Sheet>
          <SheetHeader>Details</SheetHeader>
        </Sheet>,
      ),
    ).toContain('aria-label="close"');
    const out = renderToStaticMarkup(
      <Sheet>
        <SheetHeader dismissible={false}>Details</SheetHeader>
      </Sheet>,
    );
    expect(out).toContain('Details');
    expect(out).not.toContain('<button');
  });

  it('renders side="bottom" with full-width phone geometry, max-w-2xl desktop cap, grab handle, and container forwarding', () => {
    const mountTarget = {} as HTMLElement;
    const out = renderToStaticMarkup(
      <Sheet open>
        <SheetContent side="bottom" width="sm" container={mountTarget}>
          <SheetHeader>
            <SheetTitle>Session settings</SheetTitle>
          </SheetHeader>
          <SheetBody>Controls</SheetBody>
        </SheetContent>
      </Sheet>,
    );
    expect(captured.portalContainer).toBe(mountTarget);
    expect(out).toContain('data-side="bottom"');
    expect(out).toContain('data-slot="sheet-handle"');
    expect(out).toContain('max-w-2xl');
    expect(out).toContain('max-h-[min(85dvh,680px)]');
    expect(out).toContain('data-[state=open]:animate-po-slide-up');
    expect(out).not.toContain('max-w-[calc(100vw-24px)]');
    expect(out).not.toContain('w-[360px]');
  });

  it('keeps side="right" width presets and horizontal margin without a bottom grab handle', () => {
    const out = renderToStaticMarkup(
      <Sheet open>
        <SheetContent side="right" width="sm">
          <SheetBody>Details</SheetBody>
        </SheetContent>
      </Sheet>,
    );
    expect(out).toContain('data-side="right"');
    expect(out).toContain('max-w-[calc(100vw-24px)]');
    expect(out).toContain('w-[360px]');
    expect(out).not.toContain('data-slot="sheet-handle"');
  });

  it('closes the sheet when pressing the backdrop outside bounds while a nested Select is open', () => {
    const onOpenChange = vi.fn();
    renderToStaticMarkup(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom">
          <SheetBody>Nested select</SheetBody>
        </SheetContent>
      </Sheet>,
    );

    const stopPropagation = vi.fn();
    const sheetContent = {
      querySelector: (selector: string) =>
        selector === '[data-slot="select-trigger"][data-state="open"]' ? ({} as Element) : null,
      getBoundingClientRect: () => ({ left: 100, right: 500, top: 200, bottom: 700 }),
    };

    // Inside sheet bounds: do not close.
    captured.overlayPointerDown?.({
      defaultPrevented: false,
      clientX: 250,
      clientY: 400,
      currentTarget: { nextElementSibling: sheetContent },
      stopPropagation,
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(stopPropagation).not.toHaveBeenCalled();

    // Outside sheet bounds: own the press and close the sheet.
    captured.overlayPointerDown?.({
      defaultPrevented: false,
      clientX: 20,
      clientY: 20,
      currentTarget: { nextElementSibling: sheetContent },
      stopPropagation,
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

it('keeps contained sheets and scrims within the owning frame, never falling back to body', () => {
  const frame = {} as HTMLElement;
  const render = (container: HTMLElement | null) =>
    renderToStaticMarkup(
      <Sheet modal={false} open>
        <SheetContent container={container} contained width="sm">
          Details
        </SheetContent>
      </Sheet>,
    );
  expect(render(null)).not.toContain('Details');
  const html = render(frame);
  expect(captured.portalContainer).toBe(frame);
  expect(html).toContain('absolute inset-0');
  expect(html).toContain('w-[360px]');
  expect(html).not.toContain('fixed');
});
