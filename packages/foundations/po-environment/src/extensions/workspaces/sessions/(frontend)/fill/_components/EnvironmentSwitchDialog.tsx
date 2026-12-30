import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  SettingsTitle,
  SettingsRow,
  SettingsRowTitle,
  SettingsRowText,
  SettingsRowDescription,
  SettingsCard,
  SettingsNote,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DropdownMenuItem,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { environment, environmentDialog } from '../../_lib/environmentSessionStore';
import {
  useEnvironment,
  useEnvironmentChannel,
  useSwitchModel,
  type SwitchProps,
} from '../../_lib/useEnvironmentSwitch';

function open({ sessionId, canInteract, openSettings }: WebPluginSlotProps, focus?: HTMLElement) {
  if (sessionId === null || !canInteract) return;
  environmentDialog.update(() => ({
    sessionId,
    focus,
    canInteract,
    manage: openSettings ? (environmentId) => openSettings('vault', { environmentId }) : undefined,
  }));
}
export function EnvironmentSessionMenu(props: WebPluginSlotProps) {
  const { sessionId, sessionReservationId } = props;
  const t = useT();
  const { view } = useEnvironment(environment, sessionId);
  return (
    <DropdownMenuItem
      disabled={sessionId === null || !props.canInteract}
      data-testid={`session-environment-${sessionReservationId ?? sessionId}`}
      onSelect={(event) => {
        const trigger =
          event.target instanceof Element
            ? event.target.closest('[role="menu"]')?.getAttribute('aria-labelledby')
            : null;
        open(props, trigger ? (document.getElementById(trigger) ?? undefined) : undefined);
      }}
    >
      {view.active
        ? t('environment.switch.menu', 'Environment: {name}...', { name: view.active.label })
        : t('environment.switch.menuEmpty', 'Environment...')}
    </DropdownMenuItem>
  );
}
export function EnvironmentStatus(props: WebPluginSlotProps) {
  const t = useT();
  const { view } = useEnvironment(environment, props.sessionId);
  if (view.source !== 'session' || !view.active) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="environment-strip"
      className="flex min-h-7 min-w-0 max-w-full items-center gap-2 whitespace-normal break-words text-left rounded-md border border-po-border-soft bg-po-panel/70 px-2.5 py-0.5 text-sm text-po-dim [@media(pointer:coarse)]:min-h-11 h-auto font-normal"
      disabled={!props.canInteract}
      onClick={(event) => open(props, event.currentTarget)}
    >
      {t('environment.switch.pinned', 'Pinned: {name}', { name: view.active.label })}
    </Button>
  );
}
export function EnvironmentSwitchOverlay({ holdSessionChannels, listSessions }: WebPluginSlotProps) {
  const t = useT();
  const target = useStore(environmentDialog.store);
  const { view, attempt } = useEnvironment(environment, target?.sessionId ?? null);
  useEnvironmentChannel(environment, target?.sessionId ?? null, holdSessionChannels);
  if (!target) return null;
  const { sessionId, manage } = target;
  const session = listSessions?.().find((item) => item.id === sessionId);
  function close() {
    environment.dismiss(sessionId);
    environmentDialog.update(() => null);
  }
  return (
    <Dialog
      open
      onOpenChange={(visible) => {
        if (!visible) close();
      }}
    >
      <DialogContent
        width="lg"
        onCloseAutoFocus={(event) => {
          if (target.focus?.isConnected) {
            event.preventDefault();
            target.focus.focus();
          }
        }}
        className="w-2xl gap-4 overflow-y-auto p-4 sm:p-6"
        data-testid="session-environment-dialog"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">{t('environment.switch.title', 'Session environment')}</DialogTitle>
        {session?.name?.trim() ? <p className="truncate text-xs text-po-dim">{session.name}</p> : null}
        <EnvironmentSwitchView
          key={sessionId}
          view={view}
          attempt={attempt}
          onClose={close}
          sessionId={sessionId}
          preview={environment.preview}
          onPick={(id, generation) => void environment.pick(sessionId, id, generation, target.canInteract)}
          onCheck={() => void environment.check(sessionId)}
          onManage={
            manage
              ? (id) => {
                  close();
                  manage(id);
                }
              : undefined
          }
        />
      </DialogContent>
    </Dialog>
  );
}
export function EnvironmentSwitchView(props: SwitchProps) {
  const t = useT();
  const model = useSwitchModel(props, t);
  return (
    <div className="space-y-4 text-po-text">
      <SettingsTitle aria-live="polite">{model.title}</SettingsTitle>
      {props.view.active ? (
        <div
          data-testid="session-environment-current"
          className="flex flex-wrap items-center gap-2 rounded-md border border-po-border-soft bg-po-panel px-3 py-2 text-sm text-po-text"
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-po-green" aria-hidden="true" />
          <span className="font-semibold">
            {t('environment.switch.currentEnvironment', 'Current environment: {name}', {
              name: props.view.active.label,
            })}
          </span>
        </div>
      ) : null}
      {model.rows ? (
        <SettingsCard data-testid="session-environment-options">
          {model.rows.map((row) => (
            <SettingsRow key={JSON.stringify(row.id)} className="flex-wrap">
              <SettingsRowText className="basis-48">
                <SettingsRowTitle>{row.label}</SettingsRowTitle>
                <SettingsRowDescription>{row.detail}</SettingsRowDescription>
              </SettingsRowText>
              {!row.current && !row.selected ? (
                <Button
                  variant="outline"
                  aria-label={t('environment.switch.chooseName', 'Choose {name}', { name: row.label })}
                  onClick={row.choose}
                >
                  {t('environment.switch.choose', 'Choose')}
                </Button>
              ) : null}
            </SettingsRow>
          ))}
        </SettingsCard>
      ) : null}
      <SettingsNote role="status">{model.detail}</SettingsNote>
      <footer className="flex flex-wrap gap-3">
        {model.action ? (
          <Button variant="primary" disabled={!model.submit} onClick={model.submit}>
            {model.action}
          </Button>
        ) : null}
        <Button variant="outline" onClick={props.onClose}>
          {model.rows ? t('environment.switch.cancel', 'Cancel') : t('environment.switch.close', 'Close')}
        </Button>
        {model.manage ? (
          <Button variant="outline" onClick={model.manage}>
            {t('environment.switch.manage', 'Manage environments')}
          </Button>
        ) : null}
      </footer>
    </div>
  );
}
