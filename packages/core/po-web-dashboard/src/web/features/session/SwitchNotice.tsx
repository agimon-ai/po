import { useT } from '@agimon-ai/po-core/web';
import { Button, CheckIcon, LoaderIcon, SlidersIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useState } from 'react';

import { RecoveryActions, type NoticeProps, useRecovery } from '../../components/SwitchRecovery';
import { resolveModes, selectionAxes } from '../../lib/composition';
import type { QueuedEntry, SwitchEntry } from '../../lib/sessionModel';
import { parseSelection } from '../../lib/statusLine';
import { type SettingsChange, switchCue, switchHistoryCue, switchPending, switchTarget } from '../../lib/switchCue';
import { confirmSettingsSend, sessionStoreFor } from '../../stores/sessionStore';
export function SwitchNotice(props: NoticeProps) {
  const { change, offline, heldCount } = props;
  const t = useT();
  const failed = change.phase === 'failed' && !change.resolution;
  return (
    <div className="flex min-h-8 flex-wrap items-start gap-2 px-2.5 py-1.5 text-sm text-po-dim">
      {failed ? null : (
        <div role="status" aria-live="polite" className="flex min-w-0 items-start gap-2">
          <span aria-hidden className="flex h-5 shrink-0 items-center gap-2">
            <SlidersIcon className="size-3.5" />
            {change.phase === 'complete' || change.resolution ? (
              <CheckIcon className="size-3.5" />
            ) : (
              <LoaderIcon className="size-3.5 motion-safe:animate-spin" />
            )}
          </span>
          <span className="min-w-0 break-words">{switchCue(change, t, heldCount)}</span>
        </div>
      )}
      <RecoveryActions {...props} />
      {offline && failed ? <span>{t('sessionSwitch.offline', 'Offline. Reconnect to change settings.')}</span> : null}
    </div>
  );
}

/** A completed settings switch as a quiet history line; `time` is the transcript's own time label. */
export function SwitchHistoryRow({
  entry,
  time,
}: {
  entry: Pick<SwitchEntry, 'switchId' | 'from' | 'to'>;
  time?: ReactNode;
}) {
  const t = useT();
  return (
    <div data-testid="entry-switch" className="sm:pl-12">
      <div className="flex items-start gap-4 px-1">
        <div className="flex min-w-0 flex-1 items-start gap-2 text-sm text-po-dim">
          <span aria-hidden className="flex h-5 shrink-0 items-center gap-1">
            <SlidersIcon className="size-3.5" />
            <CheckIcon className="size-3.5" />
          </span>
          <p className="min-w-0 flex-1 break-words">{switchHistoryCue(entry, t)}</p>
        </div>
        {time}
      </div>
    </div>
  );
}

export function ChangedMessage({
  value,
  onConfirm,
  disabled,
  preview,
}: {
  value: string;
  onConfirm: () => void;
  disabled?: boolean;
  preview?: string;
}) {
  const t = useT();
  const [waiting, setWaiting] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-sm text-po-dim">
      {preview ? <p className="w-full truncate">{preview}</p> : null}
      <p role="status" className="min-w-0 break-words">
        {waiting
          ? t('sessionSwitch.kept', 'Message still waiting.')
          : t('sessionSwitch.remoteWaiting', 'Your waiting message will run with {value}, set on another device', {
              value,
            })}
      </p>
      <Button className="min-h-11 max-w-full whitespace-normal break-words" disabled={disabled} onClick={onConfirm}>
        {t('sessionSwitch.sendWith', 'Send with {value}', { value })}
      </Button>
      {!waiting ? (
        <Button variant="outline" className="min-h-11" disabled={disabled} onClick={() => setWaiting(true)}>
          {t('sessionSwitch.wait', 'Keep it waiting')}
        </Button>
      ) : null}
    </div>
  );
}

/** Winners span batches, but the latest receipt names only its own axes. Fill earlier axes
 * from the committed session, never from a newer, unacknowledged local intent. */
function WaitingDecision({
  entry,
  sessionId,
  change,
  disabled,
}: {
  entry: QueuedEntry;
  sessionId: string;
  change?: SettingsChange;
  disabled: boolean;
}) {
  const t = useT();
  const store = sessionStoreFor(sessionId);
  const statuses = useStore(store, (state) => state.statuses);
  const modes = useStore(store, (state) => state.modes);
  const widgets = useStore(store, (state) => state.widgets);
  const agent = useStore(store, (state) => state.agent);
  const fast = useStore(store, (state) => state.fastMode);
  const preset = parseSelection(statuses['po-preset'] ?? '').preset;
  const changed = Object.entries(change?.winners ?? {})
    .filter(([key, winner]) => winner.revision !== (entry.displayedRevisions?.[key] ?? 0))
    .map(([key]) => key);
  const axes = new Set(changed.map((key) => key.split(':')[0]));
  const values = {
    ...Object.fromEntries(selectionAxes(statuses).map((axis) => [axis.name, axis.values])),
    ...(preset ? { preset: [preset] } : {}),
    ...(agent ? { model: [agent.provider + '/' + agent.model], thinking: [agent.thinkingLevel] } : {}),
    fast: [String(fast)],
    mode: resolveModes(statuses, widgets, modes)
      .filter((mode) => mode.availability === 'on')
      .map((mode) => mode.id),
    ...(change?.phase === 'failed' ? change.from : change?.to),
    ...change?.actual,
    ...change?.queued?.to,
  };
  const to = Object.fromEntries(Object.entries(values).filter(([key]) => axes.has(key)));
  const modeIds = changed.filter((key) => key.startsWith('mode:')).map((key) => key.slice(5));
  const off = modeIds.filter((id) => !values.mode.includes(id));
  if (modeIds.length) to.mode = modeIds.filter((id) => values.mode.includes(id));
  const ready = change && axes.size > 0 && Object.keys(to).length === axes.size;
  const value = ready
    ? switchTarget({ ...change, from: { mode: off }, to }, t, true)
    : t('sessionSwitch.new', 'the new settings');
  return (
    <ChangedMessage
      value={value}
      preview={entry.text}
      disabled={disabled || !ready || switchPending(change)}
      onConfirm={() => {
        if (store.state.settingsSwitch === change) void confirmSettingsSend(sessionId, entry.id);
      }}
    />
  );
}

/**
 * `change` is the full live projection that queued-message decisions read; `notice` is the switch to show
 * (only while it is in progress or failed and unresolved). Callers that omit `notice` show `change`.
 */
export function SessionRecovery({
  sessionId,
  change,
  notice = change,
}: {
  sessionId: string;
  change?: SettingsChange;
  notice?: SettingsChange;
}) {
  const t = useT();
  const { client, queued, permitted, offline, busy, actions } = useRecovery(sessionId);
  return (
    <>
      {notice ? <SwitchNotice {...actions(notice)} /> : null}
      {permitted
        ? queued.map((entry) => {
            if (entry.kind !== 'queued' || !entry.settingsMismatch) return null;
            return (
              <WaitingDecision
                key={JSON.stringify([entry.id, change?.winners])}
                sessionId={sessionId}
                change={change}
                entry={entry}
                disabled={offline || busy || !!Object.keys(client?.intents ?? {}).length}
              />
            );
          })
        : null}
      {offline && queued.some((entry) => entry.settingsMismatch) && change?.phase !== 'failed' ? (
        <p className="text-sm text-po-dim">{t('sessionSwitch.reconnect', 'Reconnect to confirm a waiting message.')}</p>
      ) : null}
      {client?.errors.recovery ? (
        <p role="status" className="px-3 text-sm text-po-dim">
          {client.errors.recovery}
        </p>
      ) : null}
    </>
  );
}
