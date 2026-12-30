import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CopyButton,
  Input,
  RadioGroup,
  RadioGroupItem,
  SettingsCard,
  SettingsField,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Switch,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import type { TunnelConfig, TunnelKind } from '../../../types/remoteAccess';
import { remoteAccessStore, updateRemoteSettings } from '../_lib/remoteAccessStore';
import { detectTailscaleHostname } from '../_lib/remoteApi';
import { activeTunnel, TAILSCALE_SERVE_COMMAND } from '../_lib/remoteSummary';
import {
  editedProfiles,
  invalidTunnelHostname,
  namedTunnel,
  needsFields,
  switchDraft,
  switchWarning,
  type TunnelStash,
  tailscaleTunnel,
  tunnelKinds,
  tunnelToSave,
  unavailableReason,
  withoutSaved,
} from '../_lib/tunnelOptions';
import { useUiState } from '../_lib/uiState';

/**
 * The method list Settings and the Rail dialog share: one radio row each, no card per option. An unavailable method is
 * disabled with its reason, except the
 * one already selected: that one stays choosable so the person can read why and pick another.
 */
export function TunnelMethodPicker({
  idPrefix,
  value,
  selected,
  disabled = false,
  onValueChange,
}: {
  idPrefix: string;
  value: TunnelKind;
  /** The saved method, which is never disabled. */
  selected: TunnelKind;
  disabled?: boolean;
  onValueChange: (kind: TunnelKind) => void;
}) {
  const t = useT();
  const available = useStore(remoteAccessStore, (state) => state.view?.available);
  return (
    <RadioGroup
      value={value}
      disabled={disabled}
      onValueChange={(kind) => onValueChange(kind as TunnelKind)}
      className="gap-1"
      aria-label={t('remote.ui.connectionMethod', 'Connection method')}
    >
      {tunnelKinds(t).map((option) => {
        const reason = unavailableReason(option.kind, available, t);
        return (
          <label
            key={option.kind}
            htmlFor={`${idPrefix}-${option.kind}-radio`}
            className="flex cursor-pointer items-start gap-3 rounded-md px-1 py-2 has-[button:disabled]:cursor-not-allowed has-[button:disabled]:opacity-60"
          >
            <RadioGroupItem
              id={`${idPrefix}-${option.kind}-radio`}
              value={option.kind}
              disabled={reason !== undefined && option.kind !== selected}
              data-testid={`${idPrefix}-${option.kind}`}
              className="mt-1"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-semibold text-po-hi">{option.label}</span>
              <span className="text-sm text-po-dim">{option.detail}</span>
              {reason === undefined ? null : (
                <span className="text-sm text-po-text" data-testid={`${idPrefix}-${option.kind}-reason`}>
                  {option.kind === selected
                    ? t('remote.ui.reasonOrChooseAnotherMethod', '{reason} Check again, or choose another method.', {
                        reason,
                      })
                    : reason}
                </span>
              )}
            </span>
          </label>
        );
      })}
    </RadioGroup>
  );
}

/** Named and Tailscale settings. Tailscale is only detected when the person taps Check for Tailscale. */
export function TunnelMethodFields({
  idPrefix,
  draft,
  onChange,
}: {
  idPrefix: string;
  draft: TunnelConfig;
  onChange: (update: (current: TunnelConfig) => TunnelConfig) => void;
}) {
  const t = useT();
  const [detectError, setDetectError] = useUiState<string | undefined>(`${idPrefix}/detectError`, undefined);
  const invalidHostname = invalidTunnelHostname(draft);

  function updateNamed(patch: Partial<Extract<TunnelConfig, { kind: 'named' }>>): void {
    onChange((current) => ({ ...namedTunnel(current), ...patch }));
  }

  async function detect(): Promise<void> {
    setDetectError(undefined);
    const outcome = await detectTailscaleHostname();
    if ('error' in outcome) setDetectError(outcome.error);
    else if (outcome.hostname === null)
      setDetectError(
        t(
          'remote.ui.tailscaleIsNotRunningOrSignedInOnThisMachine',
          'Tailscale is not running or signed in on this machine.',
        ),
      );
    else {
      const { hostname } = outcome;
      onChange((current) => ({ ...tailscaleTunnel(current), hostname }));
    }
  }

  if (draft.kind === 'named')
    return (
      <SettingsCard>
        <SettingsField
          id={`${idPrefix}-hostname`}
          label={t('remote.ui.hostname', 'Hostname')}
          description={
            invalidHostname ? (
              <span className="text-po-red">
                {t(
                  'remote.ui.enterTheHostnameOnlyWithoutHttpsAPortOrAPath',
                  'Enter the hostname only, without https://, a port or a path.',
                )}
              </span>
            ) : (
              t('remote.ui.theDomainYourDevicesWillOpen', 'The domain your devices will open.')
            )
          }
        >
          <Input
            id={`${idPrefix}-hostname`}
            data-testid={`${idPrefix}-hostname`}
            value={draft.hostname ?? ''}
            placeholder={
              /* no-untranslated-jsx: ignore - Literal hostname, path, or tunnel identifier. */ 'po.example.com'
            }
            aria-invalid={invalidHostname}
            spellCheck={false}
            onChange={(event) => updateNamed({ hostname: event.target.value })}
            className="font-mono text-sm"
          />
        </SettingsField>
        <SettingsField
          id={`${idPrefix}-token-file`}
          label={t('remote.ui.tokenFile', 'Token file')}
          description={t(
            'remote.ui.aLocalFileHoldingYourCloudflareConnectorTokenPoReadsTheFileAndNeverStoresTheTokenItself',
            'A local file holding your Cloudflare connector token. Po reads the file and never stores the token itself.',
          )}
        >
          <Input
            id={`${idPrefix}-token-file`}
            data-testid={`${idPrefix}-token-file`}
            value={draft.tokenFile ?? ''}
            placeholder={
              /* no-untranslated-jsx: ignore - Literal hostname, path, or tunnel identifier. */ '~/.cloudflared/po.token'
            }
            spellCheck={false}
            onChange={(event) => updateNamed({ tokenFile: event.target.value })}
            className="font-mono text-sm"
          />
        </SettingsField>
        <details className="group">
          <summary className="cursor-pointer px-5 py-3 text-sm text-po-dim hover:text-po-hi">
            {t('remote.ui.tunnelYouManageWithCloudflared', 'Tunnel you manage with cloudflared')}
          </summary>
          <div className="flex flex-col divide-y divide-po-border-soft border-t border-po-border-soft">
            <SettingsField id={`${idPrefix}-name`} label={t('remote.ui.tunnelName', 'Tunnel name')}>
              <Input
                id={`${idPrefix}-name`}
                data-testid={`${idPrefix}-name`}
                value={draft.name ?? ''}
                placeholder={/* no-untranslated-jsx: ignore - Literal hostname, path, or tunnel identifier. */ 'po'}
                spellCheck={false}
                onChange={(event) => updateNamed({ name: event.target.value })}
                className="font-mono text-sm"
              />
            </SettingsField>
            <SettingsField id={`${idPrefix}-config-file`} label={t('remote.ui.configFile', 'Config file')}>
              <Input
                id={`${idPrefix}-config-file`}
                data-testid={`${idPrefix}-config-file`}
                value={draft.configFile ?? ''}
                placeholder={
                  /* no-untranslated-jsx: ignore - Literal hostname, path, or tunnel identifier. */ '~/.cloudflared/config.yml'
                }
                spellCheck={false}
                onChange={(event) => updateNamed({ configFile: event.target.value })}
                className="font-mono text-sm"
              />
            </SettingsField>
          </div>
        </details>
      </SettingsCard>
    );

  if (draft.kind !== 'tailscale') return null;
  return (
    <SettingsCard>
      <SettingsField
        id={`${idPrefix}-tailscale-hostname`}
        label={t('remote.ui.deviceName', 'Device name')}
        description={
          detectError !== undefined || invalidHostname ? (
            <span className="text-po-red">
              {detectError ??
                t(
                  'remote.ui.enterTheDeviceDnsNameLikeDeviceTailnetTsNet',
                  'Enter the device DNS name, like device.tailnet.ts.net.',
                )}
            </span>
          ) : (
            t(
              'remote.ui.thisMachinesNameOnYourTailnetOnlyDevicesOnYourTailnetCanReachIt',
              "This machine's name on your tailnet. Only devices on your tailnet can reach it.",
            )
          )
        }
      >
        <div className="flex w-full flex-wrap gap-2">
          <Input
            id={`${idPrefix}-tailscale-hostname`}
            data-testid={`${idPrefix}-tailscale-hostname`}
            value={draft.hostname ?? ''}
            placeholder={
              /* no-untranslated-jsx: ignore - Literal hostname, path, or tunnel identifier. */ 'laptop.tailnet.ts.net'
            }
            aria-invalid={invalidHostname}
            spellCheck={false}
            onChange={(event) => {
              const hostname = event.target.value;
              onChange((current) => ({ ...tailscaleTunnel(current), hostname }));
            }}
            className="min-w-0 flex-1 basis-56 font-mono text-sm"
          />
          <Button
            variant="outline"
            size="sm"
            data-testid={`${idPrefix}-tailscale-detect`}
            onClick={() => void detect()}
          >
            {t('remote.ui.checkForTailscale', 'Check for Tailscale')}
          </Button>
        </div>
      </SettingsField>
      <SettingsField
        id={`${idPrefix}-tailscale-serve`}
        label={t('remote.ui.serveCommand', 'Serve command')}
        description={t(
          'remote.ui.runThisOnceOnThisMachinePoChecksTheAddressEachTimeRemoteAccessStarts',
          'Run this once on this machine. Po checks the address each time remote access starts.',
        )}
      >
        <div className="flex w-full items-start gap-2">
          <code
            data-testid={`${idPrefix}-tailscale-serve`}
            className="block min-w-0 flex-1 select-all break-words rounded-md bg-po-deep px-3 py-2 font-mono text-sm text-po-hi"
          >
            {/* no-untranslated-jsx: ignore - Shell command. */ TAILSCALE_SERVE_COMMAND}
          </code>
          <CopyButton text={TAILSCALE_SERVE_COMMAND} />
        </div>
      </SettingsField>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>
            <label htmlFor={`${idPrefix}-tailscale-publish`}>
              {t('remote.ui.shareWithLinkedComputers', 'Share with linked computers')}
            </label>
          </SettingsRowTitle>
          <SettingsRowDescription id={`${idPrefix}-tailscale-publish-description`}>
            {t(
              'remote.ui.listThisTailnetAddressForYourOtherComputersOnlyComputersOnYourTailnetCanUseIt',
              'List this tailnet address for your other computers. Only computers on your tailnet can use it.',
            )}
          </SettingsRowDescription>
        </SettingsRowText>
        <Switch
          id={`${idPrefix}-tailscale-publish`}
          data-testid={`${idPrefix}-tailscale-publish`}
          aria-describedby={`${idPrefix}-tailscale-publish-description`}
          checked={draft.publish === true}
          onCheckedChange={(checked) =>
            onChange((current) => {
              const { publish: _publish, ...rest } = tailscaleTunnel(current);
              return checked ? { ...rest, publish: true } : rest;
            })
          }
        />
      </SettingsRow>
    </SettingsCard>
  );
}

/**
 * The Rail dialog's "Change method" disclosure. Off: Quick and Tailcat save with one tap, Named and Tailscale ask for
 * their fields and then `Save and turn on`. On: a change saves alone or with `Save and restart to apply`, under a
 * warning that says whether devices must pair again or only reconnect; a saved change not yet running offers
 * `Restart to apply`. Local network HTTPS is shown read-only.
 */
export function TunnelMethodSwitch({
  on,
  cloudOn = false,
  busy = false,
  onTurnOn,
  onRestart,
}: {
  on: boolean;
  /** Po Cloud relay is running beside the tunnel, so its devices are unaffected. */
  cloudOn?: boolean;
  busy?: boolean;
  onTurnOn?: () => void;
  onRestart?: () => void;
}) {
  const t = useT();
  const view = useStore(remoteAccessStore, (state) => state.view);
  const [open, setOpen] = useUiState('switch/open', false);
  const [draft, setDraft] = useUiState<TunnelConfig | undefined>('switch/draft', undefined);
  // The profile the draft started from, and drafts switched away from, so switching back keeps what was typed.
  const [base, setBase] = useUiState<TunnelConfig | undefined>('switch/base', undefined);
  const [stash, setStash] = useUiState<TunnelStash>('switch/stash', {});
  const [saving, setSaving, savingState] = useUiState('switch/saving', false);
  if (view === undefined) return null;
  const saved = view.settings.tunnel;
  const running = activeTunnel(view);
  const restartRequired = view.restartRequired === true;
  const lan = view.transport === 'lan';
  const next = draft ?? saved;
  const methodChanged = JSON.stringify(next) !== JSON.stringify(saved);
  const changed = methodChanged || Object.keys(editedProfiles(stash)).length > 0;
  const invalid = invalidTunnelHostname(next);

  function close(): void {
    setOpen(false);
    setDraft(undefined);
    setBase(undefined);
  }

  function cancel(): void {
    close();
    setStash({});
  }

  async function save(tunnel: TunnelConfig, then?: () => void, from: TunnelStash = stash): Promise<void> {
    if (savingState.state) return;
    setSaving(true);
    const sent = editedProfiles(from);
    try {
      if (
        await updateRemoteSettings({
          tunnel: tunnelToSave(tunnel),
          ...(Object.keys(sent).length > 0 ? { tunnelProfiles: sent } : {}),
        })
      ) {
        close();
        setStash((current) => withoutSaved(current, sent));
        then?.();
      }
    } finally {
      setSaving(false);
    }
  }

  function choose(kind: TunnelKind): void {
    // An edit to the saved method before any switch leaves `base` unset; it started from the saved method.
    const choice = switchDraft(kind, { draft: next, base: base ?? saved, stash }, view?.settings.tunnelProfiles);
    setDraft(choice.draft);
    setBase(choice.base);
    setStash(choice.stash);
    // Off, a method with nothing to fill in is one tap. Everything else waits for an explicit save.
    if (!on && !needsFields(kind)) void save(choice.draft, undefined, choice.stash);
  }

  if (!open)
    return (
      <Button
        variant="ghost"
        size="sm"
        className="self-start"
        data-testid="remote-switch-open"
        aria-expanded={false}
        onClick={() => setOpen(true)}
      >
        {t('remote.ui.changeMethod', 'Change method')}
      </Button>
    );

  const disabled = lan || busy || saving;
  return (
    <div className="flex flex-col gap-3" data-testid="remote-switch">
      {lan ? (
        <p className="text-sm text-po-dim" data-testid="remote-switch-lan">
          {t(
            'remote.ui.localNetworkHttpsIsSetByThisComputersEnvironment',
            "Local network HTTPS is set by this computer's environment. Tunnel settings are ignored while it is on.",
          )}
        </p>
      ) : null}
      <TunnelMethodPicker
        idPrefix="remote-switch"
        value={next.kind}
        selected={saved.kind}
        disabled={disabled}
        onValueChange={choose}
      />
      {!lan && needsFields(next.kind) ? (
        <TunnelMethodFields
          idPrefix="remote-switch"
          draft={next}
          onChange={(update) => setDraft((current) => update(current ?? saved))}
        />
      ) : null}
      {on && (methodChanged || restartRequired) ? (
        <p className="text-sm text-po-text" role="status" data-testid="remote-switch-warning">
          {switchWarning(running, next, cloudOn, t)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {on && changed ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="remote-switch-save"
            loading={saving}
            disabled={disabled || invalid}
            onClick={() => void save(next)}
          >
            {t('remote.ui.saveConnectionMethod', 'Save connection method')}
          </Button>
        ) : null}
        {on && changed && (methodChanged || restartRequired) ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="remote-switch-restart"
            loading={saving}
            disabled={disabled || invalid}
            onClick={() => void save(next, onRestart)}
          >
            {t('remote.ui.saveAndRestartToApply', 'Save and restart to apply')}
          </Button>
        ) : null}
        {on && !changed && restartRequired && onRestart !== undefined ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="remote-switch-apply"
            disabled={disabled}
            onClick={() => {
              close();
              onRestart();
            }}
          >
            {t('remote.ui.restartToApply', 'Restart to apply')}
          </Button>
        ) : null}
        {!on && needsFields(next.kind) ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="remote-switch-turn-on"
            loading={saving}
            disabled={disabled || invalid}
            onClick={() => void save(next, onTurnOn)}
          >
            {t('remote.ui.saveAndTurnOn', 'Save and turn on')}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" data-testid="remote-switch-close" aria-expanded onClick={cancel}>
          {changed ? t('remote.ui.cancel', 'Cancel') : t('remote.ui.close', 'Close')}
        </Button>
      </div>
    </div>
  );
}
