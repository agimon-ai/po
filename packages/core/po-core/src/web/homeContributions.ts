import type { DashboardTileData } from './types/webPlugin';

/**
 * What a plugin may add to Home. `po-home` declares both slots, so they exist only where it is selected;
 * the contract lives here because the clients that draw Home import no foundation plugin.
 */
export const HOME_TAB_SLOT = 'po-home.tab';
export const HOME_GRID_SLOT = 'po-home.grid';

/** A `po-home.tab` fill. The fill id names the tab, and it shows once a grid fill puts something in it. */
export interface HomeTabContribution {
  version: 1;
  title: string;
}

/** A `po-home.grid` fill: one body-only tile. Home draws its frame, as it does for `dashboard-tiles`. */
export interface HomeGridContribution extends Omit<DashboardTileData, 'homeSection' | 'surfaces'> {
  /** `<plugin id>.<tab fill id>`. Without it, or while no such tab is installed, the tile sits on Today. */
  tab?: string;
}

/** Reject malformed tile presentation without executing its body. */
export function parseDashboardTileData(input: unknown): DashboardTileData | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const data = input as Record<string, unknown>;
  if (data.version !== 1 || typeof data.title !== 'string' || data.title.trim() === '') return null;
  if (data.size !== undefined && !['small', 'wide', 'tall', 'large'].includes(data.size as string)) return null;
  if (data.column !== undefined && data.column !== 'main' && data.column !== 'side') return null;
  if (
    data.icon !== undefined &&
    typeof data.icon !== 'function' &&
    (typeof data.icon !== 'object' || data.icon === null)
  )
    return null;
  if (data.combinesComputers !== undefined && typeof data.combinesComputers !== 'boolean') return null;
  if (data.dataScope !== undefined && data.dataScope !== 'host' && data.dataScope !== 'global') return null;
  if (
    data.surfaces !== undefined &&
    (!Array.isArray(data.surfaces) || data.surfaces.some((surface) => surface !== 'home' && surface !== 'workspace'))
  )
    return null;
  if (data.open !== undefined) {
    if (typeof data.open !== 'object' || data.open === null || Array.isArray(data.open)) return null;
    const open = data.open as Record<string, unknown>;
    if ((open.kind !== 'page' && open.kind !== 'settings') || typeof open.id !== 'string' || open.id.trim() === '')
      return null;
  }
  return input as DashboardTileData;
}

export function parseHomeTabContribution(input: unknown): HomeTabContribution | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const { version, title } = input as Record<string, unknown>;
  if (version !== 1 || typeof title !== 'string' || title.trim() === '') return null;
  return { version, title: title.trim() };
}

export function parseHomeGridContribution(input: unknown): HomeGridContribution | null {
  const tile = parseDashboardTileData(input);
  if (tile === null) return null;
  const { homeSection: _section, surfaces: _surfaces, ...data } = tile as DashboardTileData & { tab?: unknown };
  if (data.tab !== undefined && (typeof data.tab !== 'string' || !/^[^.]+\..+$/u.test(data.tab))) return null;
  return data as HomeGridContribution;
}
