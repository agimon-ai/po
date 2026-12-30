import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  ChevronDownIcon,
  DownloadIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PlusIcon,
} from '@agimon-ai/po-web-components';
import { StagedUpdate } from '@agimon-ai/po-web-dashboard/views';
import { Link } from '@tanstack/react-router';

import type { groupCamps } from '../_domain/world';

type Camps = ReturnType<typeof groupCamps>;

export function WorldMap({
  camps,
  current,
  open,
  setOpen,
  visit,
  onAddWorkspace,
}: {
  onAddWorkspace: () => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  visit: (id: string) => void;
  camps: Camps;
  current?: Camps[number];
}) {
  const t = useT();
  const title = t('outback.world.switch', 'Switch workspace');
  return (
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      {/* One row beside the scene's own sound and zoom controls, so the update never covers them. */}
      <div className="absolute top-3 right-41 z-20 flex max-w-[min(45%,calc(100%-11rem))] items-center gap-2">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label={current ? title + ': ' + current.name : title}
            className="min-h-11 min-w-0 rounded-full border border-white/25 bg-black/60 px-4 text-white backdrop-blur-lg hover:bg-black/75 hover:text-white"
          >
            <span className="truncate">{current?.name ?? title}</span>
            <ChevronDownIcon size={16} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <StagedUpdate>
          {({ label, phase, apply }) => (
            <Button
              variant="ghost"
              data-testid="staged-update-apply"
              title={label}
              aria-label={label}
              aria-busy={phase === 'applying'}
              onClick={apply}
              className={`size-11 shrink-0 rounded-full border border-white/25 bg-black/60 p-0 backdrop-blur-lg hover:bg-black/75 ${
                phase === 'failed' ? 'text-po-yellow hover:text-po-yellow' : 'text-white hover:text-white'
              }`}
            >
              {phase === 'failed' ? (
                <AlertIcon size={18} aria-hidden="true" />
              ) : (
                <DownloadIcon
                  size={18}
                  aria-hidden="true"
                  className={phase === 'applying' ? 'motion-safe:animate-pulse' : ''}
                />
              )}
            </Button>
          )}
        </StagedUpdate>
      </div>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        collisionPadding={12}
        aria-label={title}
        className="max-h-[min(50dvh,22rem)] w-56 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain"
      >
        {camps.map((camp) => (
          <DropdownMenuItem key={camp.id ?? 'general'} asChild textValue={camp.name} className="min-h-11 gap-3">
            <Link
              {...(camp.id
                ? { to: '/workspace/$workspaceId' as const, params: { workspaceId: camp.id } }
                : { to: '/' as const, hash: 'outback-general' })}
              activeOptions={{ exact: true, includeHash: true }}
              aria-current={camp === current ? 'page' : undefined}
              onClick={() => visit(camp.members[0].id)}
            >
              <span className="min-w-0 flex-1 truncate">{camp.name}</span>
              <span className="text-xs opacity-65 tabular-nums">{camp.members.length}</span>
              {camp === current && <span aria-hidden="true">✓</span>}
            </Link>
          </DropdownMenuItem>
        ))}
        {camps.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem className="min-h-11 gap-2" onSelect={onAddWorkspace}>
          <PlusIcon aria-hidden="true" className="size-4" />
          {t('template3d.addWorkspace', 'Add workspace')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
