import {
  BranchIcon,
  CalendarIcon,
  cn,
  GlobeIcon,
  ImageIcon,
  MessageIcon,
  PaletteIcon,
  PuzzleIcon,
  SearchIcon,
  SmartphoneIcon,
  TaskIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import type { ComponentType } from 'react';

import type { PluginIconKey } from '../../../types/plugins';

const ICONS: Readonly<Record<PluginIconKey, ComponentType<{ className?: string }>>> = {
  image: ImageIcon,
  calendar: CalendarIcon,
  users: UsersIcon,
  globe: GlobeIcon,
  search: SearchIcon,
  branch: BranchIcon,
  palette: PaletteIcon,
  task: TaskIcon,
  message: MessageIcon,
  puzzle: PuzzleIcon,
  smartphone: SmartphoneIcon,
};

/**
 * The plugin's own logo when it ships one, else its own mark, else its icon, on a quiet tile.
 * Decorative: the name beside it carries the meaning.
 */
export function PluginMark({
  icon,
  logo,
  mark,
  size = 'md',
}: {
  icon: PluginIconKey;
  logo?: string | undefined;
  mark?: ComponentType<{ className?: string }> | undefined;
  size?: 'sm' | 'md' | 'lg';
}) {
  const Icon = mark ?? ICONS[icon];
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md border border-po-border-soft bg-po-deep text-po-green',
        size === 'sm' && 'h-6 w-6 [&_svg]:h-3.5 [&_svg]:w-3.5',
        size === 'md' && 'h-9 w-9 [&_svg]:h-4.5 [&_svg]:w-4.5',
        size === 'lg' && 'h-12 w-12 [&_svg]:h-6 [&_svg]:w-6',
      )}
    >
      {logo === undefined ? <Icon /> : <img src={logo} alt="" className="h-full w-full rounded-md object-contain" />}
    </span>
  );
}
