import { useT } from '@agimon-ai/po-core/web';
import { Button, Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { ScopeSwitchProps } from '../../components/ScopeSwitch';

/** One workspace the chooser can switch to. */
export interface SpaceChooserWorkspace {
  id: string;
  label: string;
  detail?: string;
}

interface SpaceChooserProps extends Omit<ScopeSwitchProps, 'destination'> {
  organizationName?: string;
  onLibrary?: () => void;
  library?: boolean;
  defaultOpen?: boolean;
  /** Every workspace to list by name. Without it, only the workspace in `scopes` is listed. */
  workspaces?: readonly SpaceChooserWorkspace[];
  /** The workspace the page shows. */
  workspaceId?: string;
  onWorkspaceChange?: (workspaceId: string) => void;
}

interface SpaceOption {
  key: string;
  name: string;
  description?: string;
  selected: boolean;
  select: () => void;
}

/**
 * Where plugin changes land: the host, one workspace by name, or the organization library. Host and
 * Workspace are listed under their own headings, the same as the Settings top bar.
 */
export function SpaceChooser({
  scope,
  scopes,
  onScopeChange,
  organizationName,
  onLibrary,
  library,
  defaultOpen = false,
  workspaces,
  workspaceId,
  onWorkspaceChange,
}: SpaceChooserProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const title = t('webDashboard.plugins.space.choose', 'Choose space');
  const host = t('webDashboard.settings.menu.host', 'Host');
  const workspace = t('webDashboard.plugins.space.workspace', 'Workspace');
  // Cloud settings shared across hosts, named Global as in Settings; listed only with an organization.
  const cloud = t('webDashboard.settings.section.global.label', 'Global');
  const showLibrary = organizationName?.trim() && onLibrary;
  const inLibrary = Boolean(showLibrary && library);
  const listed = workspaces !== undefined && workspaces.length > 0 && onWorkspaceChange !== undefined;
  const selectedWorkspace = listed ? workspaces.find((candidate) => candidate.id === workspaceId) : undefined;
  const active = inLibrary
    ? [cloud, organizationName]
    : scope.kind === 'host'
      ? [host, scope.label]
      : [workspace, selectedWorkspace?.label ?? scope.label];
  const hostOptions: SpaceOption[] = scopes
    .filter((option) => option.kind === 'host')
    .map((option) => ({
      key: `host:${option.label}`,
      name: option.label,
      selected: !inLibrary && scope.kind === 'host' && scope.label === option.label,
      select: () => onScopeChange(option),
    }));
  const workspaceOptions: SpaceOption[] = listed
    ? workspaces.map((candidate) => ({
        key: `workspace:${candidate.id}`,
        name: candidate.label,
        description: candidate.detail,
        selected: !inLibrary && scope.kind === 'workspace' && candidate.id === workspaceId,
        select: () => {
          const current = scopes.find((option) => option.kind === 'workspace');
          // The workspace already shown only needs its side picked; another one opens in its place.
          if (candidate.id === workspaceId && current) onScopeChange(current);
          else onWorkspaceChange(candidate.id);
        },
      }))
    : scopes
        .filter((option) => option.kind === 'workspace')
        .map((option) => ({
          key: `workspace:${option.label}`,
          name: option.label,
          selected: !inLibrary && scope.kind === 'workspace' && scope.label === option.label,
          select: () => onScopeChange(option),
        }));
  const libraryOptions: SpaceOption[] =
    organizationName && showLibrary
      ? [
          {
            key: 'library',
            name: organizationName,
            description: t('webDashboard.plugins.space.libraryDetail', 'Organization library'),
            selected: inLibrary,
            select: showLibrary,
          },
        ]
      : [];
  const groups = [
    { key: 'host', label: host, options: hostOptions },
    { key: 'workspace', label: workspace, options: workspaceOptions },
    { key: 'library', label: cloud, options: libraryOptions },
  ].filter((group) => group.options.length > 0);
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          data-testid="plugins-space"
          data-scope={inLibrary ? 'library' : scope.kind}
          className="min-w-0 max-w-full gap-1"
        >
          <span className="truncate">{active.join(' · ')}</span>
          <span aria-hidden>▾</span>
        </Button>
      </PopoverTrigger>
      {open && <div aria-hidden className="pointer-events-none fixed inset-0 z-40 bg-po-bg/60" />}
      <PopoverContent
        align="end"
        sideOffset={20}
        aria-label={title}
        className="max-h-dvh w-72 overflow-y-auto px-4 pb-2 shadow-lg"
      >
        <h2 className="pt-4 font-semibold">{title}</h2>
        {groups.map((group) => (
          <div key={group.key} role="group" aria-label={group.label} className="pt-3">
            <h3 className="text-xs font-medium tracking-wide text-po-dim uppercase">{group.label}</h3>
            {group.options.map(({ key, name, description, selected, select }) => (
              <PopoverClose asChild key={key}>
                <Button
                  variant="ghost"
                  aria-pressed={selected}
                  data-testid={`plugins-space-${key}`}
                  title={description}
                  onClick={select}
                  className="h-auto min-h-11 text-po-hi justify-between gap-3 rounded-none border-b border-po-border-soft px-0 py-2.5 text-left whitespace-normal"
                >
                  <span className="min-w-0 wrap-anywhere">
                    <span className="block font-semibold text-po-hi">{name}</span>
                    {description ? (
                      <span className="block truncate text-sm font-normal text-po-dim">{description}</span>
                    ) : null}
                  </span>
                  {selected && <span aria-hidden>✓</span>}
                </Button>
              </PopoverClose>
            ))}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
