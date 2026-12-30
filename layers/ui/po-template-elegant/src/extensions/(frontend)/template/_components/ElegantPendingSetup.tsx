import { useT, type WebTemplateRailActions, type WebTemplateRailPendingSetup } from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
} from '@agimon-ai/po-web-components';
import { useDashboardState } from '@agimon-ai/po-web-dashboard';

/** A setup-only reservation: no runtime, so it offers removal and nothing else. */
export function ElegantPendingSetup({
  sessionId,
  setup,
  actions,
}: {
  sessionId: string;
  setup: WebTemplateRailPendingSetup;
  actions: WebTemplateRailActions;
}) {
  const t = useT();
  const key = JSON.stringify(['rail/setup', sessionId, setup.id]);
  const [busy, setBusy, busyState] = useDashboardState(`${key}/busy`, false);
  const [error, setError] = useDashboardState(`${key}/error`, '');
  const remove = async (): Promise<void> => {
    if (busyState.state) return;
    setBusy(true);
    setError('');
    const result = await actions.removePendingSetup(sessionId, setup.id);
    setBusy(false);
    if (result !== undefined) setError(result.error);
  };
  return (
    <div
      data-testid={`pending-session-${setup.id}`}
      className="ml-9 flex flex-col gap-0.5 rounded-lg border border-dashed border-po-border-soft px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-base font-semibold text-po-hi">{setup.name}</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              title={t('templateElegant.pendingSetup.actions', 'session setup actions')}
              disabled={busy}
              data-testid={`pending-session-menu-${setup.id}`}
            >
              <KebabIcon className="h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
              {t('templateElegant.pendingSetup.remove', 'remove setup')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p className={setup.failed ? 'text-sm text-po-red' : 'text-sm text-po-dim'}>{setup.status}</p>
      {setup.recovery ? (
        <p role={setup.failed ? 'alert' : undefined} className="text-sm text-po-dim">
          {setup.recovery}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {error}
        </p>
      ) : null}
    </div>
  );
}
