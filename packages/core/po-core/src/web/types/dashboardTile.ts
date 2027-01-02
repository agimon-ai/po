import type { ActivityGroupContribution } from './webPluginSlotProps';

export type DashboardTileSize = 'small' | 'wide' | 'tall' | 'large';

/** Presentation for a body-only `dashboard-tiles` fill. The host draws its frame. */
export interface DashboardTileData {
  /** Home places operational tiles after decisions and before activity history. */
  homeSection?: 'blockers' | 'health';
  version: 1;
  title: string;
  icon?: ActivityGroupContribution['icon'];
  size?: DashboardTileSize;
  /** Web column preference; native keeps the fill's reading order. */
  column?: 'main' | 'side';
  open?: { kind: 'page' | 'settings'; id: string };
  /** Global fills default to Home only; workspace fills belong to their workspace. */
  surfaces?: Array<'home' | 'workspace'>;
  /** Native Home may combine one person's computers, just as legacy Home cards do. */
  combinesComputers?: boolean;
  /**
   * `global` when the tile's data does not depend on the host (it reads a shared backend), so every
   * host returns the same thing. Multi-host Home then renders it once per person, from one connected
   * host, and passes only that host so the tile calls its API once. Defaults to `host`.
   */
  dataScope?: 'host' | 'global';
}
