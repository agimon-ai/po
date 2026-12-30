import { useT } from '@agimon-ai/po-core/web';
import { Button, PaletteIcon } from '@agimon-ai/po-web-components';

import type { GalleryProps } from './galleryRows';

export function ActivityGallery({
  rows,
  activeId,
  frameId,
  loaded,
  onToggle,
  onSelect,
  onOpen,
  onRetry,
}: GalleryProps) {
  const t = useT();
  const subsystem = rows.every((row) => row.subsystem === rows[0]?.subsystem) ? rows[0]?.subsystem : undefined;
  return (
    <section className="w-full max-w-sm self-start rounded-lg border border-po-border bg-po-panel text-sm">
      <h2 className="flex items-center gap-2 p-3 text-base font-semibold text-po-hi">
        <PaletteIcon className="size-4" />
        {t('styleSystem.ui.styleSystem', 'Style system')}
        {subsystem && <span className="ml-auto rounded-md bg-po-rail px-2 py-1 text-xs font-medium">{subsystem}</span>}
      </h2>
      {rows.map((row) => {
        const active = activeId === row.id;
        return (
          <div key={row.id} className="border-t border-po-border">
            <button
              type="button"
              aria-expanded={active}
              onClick={() => onToggle(row.id)}
              className="flex min-h-11 w-full items-center gap-3 p-3 text-left hover:bg-po-rail"
            >
              {row.src && <img src={row.src} alt="" className="w-12 rounded-sm" />}
              <strong className="min-w-0 flex-1 break-words font-semibold text-po-hi">
                {row.name}
                {!subsystem && row.subsystem && <span className="block text-xs text-po-dim">{row.subsystem}</span>}
              </strong>
              <span
                className={
                  active
                    ? 'rounded-md bg-po-selected px-2 py-1 text-xs text-po-on-selected'
                    : 'rounded-md bg-po-rail px-2 py-1 text-xs'
                }
              >
                {row.status}
              </span>
            </button>
            {active && (
              <div className="px-3 pb-3 text-po-dim">
                {row.scheme} ·{' '}
                {row.frames.length === 1
                  ? t('styleSystem.ui.oneFrame', '1 frame')
                  : t('styleSystem.ui.frameCount', '{count} frames', { count: row.frames.length })}
                <div className="my-3 flex flex-wrap gap-2">
                  {row.frames.map((frame) => {
                    const src = frame.src ?? loaded[frame.id];
                    return (
                      <button
                        key={frame.id}
                        type="button"
                        className="min-h-11 min-w-16 flex-1 text-left"
                        aria-pressed={frame.id === frameId}
                        onClick={() => onSelect(frame.id)}
                      >
                        {src ? (
                          <img
                            src={src}
                            alt=""
                            className={
                              frame.id === frameId
                                ? 'mb-1 rounded-sm ring-2 ring-po-selected'
                                : frame.pressed
                                  ? 'mb-1 scale-95 rounded-sm'
                                  : 'mb-1 rounded-sm active:scale-95'
                            }
                          />
                        ) : (
                          <span className="block text-xs">
                            {src === null
                              ? t('styleSystem.ui.unavailable', 'Unavailable')
                              : t('styleSystem.ui.loading', 'Loading')}
                          </span>
                        )}
                        {frame.label}
                      </button>
                    );
                  })}
                </div>
                {Object.values(loaded).includes(null) && (
                  <Button variant="outline" onClick={onRetry}>
                    {t('styleSystem.ui.tryAgain', 'Try again')}
                  </Button>
                )}
                <Button variant="primary" className="min-h-11 w-full" onClick={onOpen}>
                  {t('styleSystem.ui.openReview', 'Open review')}
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
