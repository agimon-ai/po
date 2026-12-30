import { PO_REGIONS, useT } from '@agimon-ai/po-core/web';
import type { ComponentType, ReactNode } from 'react';

import { GLASS } from './DesktopWindow';

/** One right-rail tab: Activity, a plugin's face, or Context. */
export interface RailFace {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  /** Items wanting the person's eye: on Activity what waits on them, such as approvals; elsewhere what is new. Zero shows nothing. */
  badge: number;
  /** Names the piece of work this tab belongs to; neighbouring tabs that share it are drawn as one group. */
  group?: string;
}

/**
 * A rail tab other than Activity, filling the right column with the panel its package draws.
 * The tab itself lives in the bar, so this frame carries only the name and the count.
 */
export function DesktopRail({
  face,
  ownsScroll,
  overlay,
  children,
}: {
  face: RailFace;
  /** The panel scrolls itself; otherwise the frame scrolls it. */
  ownsScroll: boolean;
  /** Phone width: the column floats over the windows instead of taking space. */
  overlay: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const Glyph = face.icon;
  return (
    <aside
      data-po-region={PO_REGIONS.activity}
      data-testid={`desktop-rail-${face.id}`}
      aria-label={face.label}
      className={`flex w-[22rem] max-w-[calc(100%-1.5rem)] shrink-0 flex-col py-3 pr-3 pl-2 ${
        overlay ? 'absolute inset-y-0 right-0 z-[60] pl-3' : ''
      }`}
    >
      <section className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl shadow-sm ${GLASS}`}>
        <header className="flex h-11 shrink-0 items-center gap-2 px-4">
          <Glyph aria-hidden className="size-4 text-po-dim" />
          <span className="truncate text-base font-semibold text-po-hi">{face.label}</span>
          <span className="flex-1" />
          {face.badge > 0 ? (
            <span className="shrink-0 text-sm text-po-dim">
              {t('templateDesktop.bar.newCount', '{count} new', { count: face.badge })}
            </span>
          ) : null}
        </header>
        <div className={`flex min-h-0 flex-1 flex-col ${ownsScroll ? '' : 'overflow-y-auto overscroll-contain'}`}>
          {children}
        </div>
      </section>
    </aside>
  );
}
