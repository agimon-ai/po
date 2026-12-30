import { useT, type DashboardTileData, type DashboardTileSize } from '@agimon-ai/po-core/web';
import { Button, ChevronRightIcon, Panel } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { ToolRendererBoundary } from '../lib/ToolRendererBoundary';

export interface DashboardTileView {
  id: string;
  size?: DashboardTileSize;
  column?: DashboardTileData['column'];
  body: ReactNode;
  title?: string;
  icon?: DashboardTileData['icon'];
  onOpen?: () => void;
  /** Existing full-card fills keep their own heading and natural content height. */
  legacy?: boolean;
}

const spans: Record<DashboardTileSize, string> = {
  small: '',
  wide: '@min-[340px]:col-span-2',
  tall: 'row-span-2',
  large: 'row-span-2 @min-[340px]:col-span-2',
};

/** Explicit columns stack independently; unpositioned fills retain their size-based grid. */
export function DashboardTileGrid({ tiles }: { tiles: readonly DashboardTileView[] }) {
  const columns = tiles.some((tile) => tile.column !== undefined)
    ? [
        { name: 'main', tiles: tiles.filter((tile) => tile.column !== 'side') },
        { name: 'side', tiles: tiles.filter((tile) => tile.column === 'side') },
      ].filter((column) => column.tiles.length > 0)
    : undefined;
  return (
    <div className="@container min-w-0">
      <div
        data-testid="dashboard-tile-grid"
        className={
          columns
            ? columns.length > 1
              ? 'grid grid-cols-1 items-start gap-4 @min-[768px]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]'
              : 'grid grid-cols-1 items-start gap-4'
            : 'grid grid-cols-1 items-start gap-4 @min-[340px]:grid-cols-2 @min-[960px]:grid-cols-4'
        }
      >
        {columns
          ? columns.map((column) => (
              <div key={column.name} data-dashboard-column={column.name} className="flex min-w-0 flex-col gap-4">
                {column.tiles.map((tile) => (
                  <DashboardTile key={tile.id} tile={tile} />
                ))}
              </div>
            ))
          : tiles.map((tile) => <DashboardTile key={tile.id} tile={tile} span />)}
      </div>
    </div>
  );
}

function DashboardTile({ tile, span = false }: { tile: DashboardTileView; span?: boolean }) {
  const t = useT();
  const { id, size = 'small', title, icon: Icon, body, onOpen, legacy = false } = tile;
  return (
    // `empty:hidden`: a legacy body that draws nothing, such as an idle home-attention card, leaves no gap.
    <div data-tile-id={id} data-tile-size={size} className={`min-w-0 empty:hidden ${span ? spans[size] : ''}`}>
      <ToolRendererBoundary toolName={id}>
        {(failed) =>
          failed ? null : legacy ? (
            body
          ) : (
            <Panel className="flex min-w-0 flex-col">
              <div className="flex min-h-11 items-center gap-2 px-3 py-2">
                {Icon ? <Icon aria-hidden className="size-4 shrink-0 text-po-dim" /> : null}
                <h2 className="min-w-0 flex-1 break-words text-base font-semibold text-po-hi">{title}</h2>
                {onOpen ? (
                  <Button
                    variant="ghost"
                    size="icon-md"
                    aria-label={t('webDashboard.tiles.open', 'Open {title}', { title: String(title) })}
                    onClick={onOpen}
                  >
                    <ChevronRightIcon aria-hidden className="size-4" />
                  </Button>
                ) : null}
              </div>
              <div className="min-w-0 border-t border-po-border-soft p-3">{body}</div>
            </Panel>
          )
        }
      </ToolRendererBoundary>
    </div>
  );
}
