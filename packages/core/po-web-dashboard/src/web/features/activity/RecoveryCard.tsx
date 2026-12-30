import type { HubLifecycleSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  RefreshIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { splitHostId } from '../../lib/hostIdentity';
import {
  applySessionRecovery,
  checkSessionRecovery,
  reviveSession,
  type CheckSessionRecoveryResult,
  type SessionRecoveryBlocker,
  type SessionRecoveryChange,
} from '../../lib/hubApi';
import { accountStore } from '../../stores/accountStore';
import { sessionsStore } from '../../stores/sessionsStore';

/** Mounted only for the focused failed attempt. Never request a wake on mount or refresh. */
type RecoveryProps = Pick<HubLifecycleSnapshot, 'sessionId' | 'reason'> & { state?: 'failed' };

export function SessionRecovery(props: RecoveryProps) {
  const { sessionId } = props;
  const host = splitHostId(sessionId)?.hostId ?? 'default';
  const epoch = useStore(sessionsStore, (s) => s.hostAuthOwnerEpochs?.[host]);
  const account = useStore(accountStore, (s) => s.draftOwnerKey);
  const meta = useStore(sessionsStore, (s) => s.byId[sessionId]);
  if (!meta?.canInteract || !meta.summary.dormant) return null;
  // Unmount both check and apply state when their dormant target changes.
  return <DormantRecovery key={JSON.stringify([sessionId, meta.summary.workspaceId, account, epoch])} {...props} />;
}

function DormantRecovery({ sessionId, reason, state }: RecoveryProps) {
  const [check, setCheck] = useState<CheckSessionRecoveryResult>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    void checkSessionRecovery(sessionId).then((result) => {
      if (current) setCheck(result);
    });
    return () => {
      current = false;
    };
  }, [sessionId, revision]);
  return (
    <RecoveryView
      state={state}
      key={revision}
      reason={reason}
      check={check}
      onCheck={() => {
        setCheck(undefined);
        setRevision((n) => n + 1);
      }}
      onApply={(changes) => (changes.length ? applySessionRecovery(sessionId, changes) : reviveSession(sessionId))}
    />
  );
}

interface RecoveryCardProps {
  reason?: HubLifecycleSnapshot['reason'];
  check?: CheckSessionRecoveryResult;
  onCheck: () => void;
  onApply: (changes: SessionRecoveryChange[]) => Promise<{ error: string } | { ok: true } | { deferred: true }>;
}

export function RecoveryView(props: { state: 'saved' } | (RecoveryCardProps & { state?: 'failed' })) {
  const t = useT();
  if (!props.state) return <RecoveryCard {...props} />;
  return (
    <div>
      <p role="status" className="mb-3 text-sm leading-relaxed text-po-dim">
        {props.state === 'saved'
          ? t('webDashboard.recovery.messageSaved', 'Message saved. Waiting for the session to start.')
          : t(
              'webDashboard.recovery.preparationFailed',
              'Your message was saved but not sent to the model. Wake the session, then resend the message when you’re ready.',
            )}
      </p>
      {props.state === 'failed' ? <RecoveryCard {...props} /> : null}
    </div>
  );
}

export function RecoveryCard({ reason, check, onCheck, onApply }: RecoveryCardProps) {
  const t = useT();
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const labels = {
    profile: [t('webDashboard.recovery.profile', 'Profile'), t('webDashboard.recovery.noProfile', 'No profile')],
    preset: [
      t('webDashboard.recovery.preset', 'Preset'),
      t('webDashboard.recovery.defaultPreset', 'Use default preset'),
    ],
    domain: [t('webDashboard.recovery.domain', 'Domain'), t('webDashboard.recovery.removeDomain', 'Remove domain')],
    mode: [t('webDashboard.recovery.mode', 'Mode'), t('webDashboard.recovery.disableMode', 'Disable mode')],
    model: [t('webDashboard.recovery.model', 'Model'), t('webDashboard.recovery.defaultModel', 'Use default model')],
  };
  const blockers = check && 'blockers' in check ? check.blockers : [];
  const fieldKey = ({ kind, missing }: SessionRecoveryBlocker) => JSON.stringify([kind, missing]);
  // Encode null separately from every valid name. A required replacement is never chosen for the person.
  const valueFor = (item: SessionRecoveryBlocker) => selected[fieldKey(item)] ?? (item.allowNone ? 'none' : '');
  const apply = async () => {
    if (busy || !check || 'error' in check || blockers.some((item) => !valueFor(item))) return;
    setBusy(true);
    setError('');
    const changes = blockers.map((item) => ({
      kind: item.kind,
      missing: item.missing,
      replacement: valueFor(item) === 'none' ? null : valueFor(item).slice(1),
    }));
    const result = await onApply(changes);
    setBusy(false);
    if ('error' in result) setError(result.error);
    else if ('deferred' in result) setError(t('webDashboard.recovery.deferred', 'Wake needs confirmation. Try again.'));
  };
  const status = !check
    ? t('webDashboard.recovery.checking', 'Checking session settings…')
    : blockers.length
      ? t('webDashboard.recovery.description', 'Resolve missing dependencies to wake this session.')
      : reason?.startsWith('profile_')
        ? t('webDashboard.recovery.profileFailed', 'Po could not load the saved profile.')
        : t('webDashboard.recovery.failed', 'Po could not start this session.');
  return (
    <section
      data-testid="recovery-card"
      aria-busy={busy || !check}
      className="min-w-0 rounded-xl border border-po-border bg-po-panel p-4"
    >
      <div className="flex gap-2">
        <AlertIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-yellow" />
        <div>
          <h3 className="text-base font-semibold text-po-hi">
            {t('webDashboard.recovery.blocked', 'Session blocked')}
          </h3>
          <p role="status" className="mt-1 text-sm leading-relaxed text-po-dim">
            {status}
          </p>
        </div>
      </div>
      {blockers.length > 0 ? (
        <div className="mt-4 grid gap-4 border-t border-po-border pt-3">
          {blockers.map((item) => {
            const key = fieldKey(item);
            const [label, none] = labels[item.kind];
            return (
              <div key={key} className="min-w-0">
                <div className="mb-1 flex justify-between gap-2 text-sm text-po-dim">
                  <span>{label}</span>
                  <span className="text-right wrap-anywhere text-po-yellow">{item.missing}</span>
                </div>
                <Select
                  disabled={busy}
                  value={valueFor(item)}
                  onValueChange={(value) => setSelected((old) => ({ ...old, [key]: value }))}
                >
                  <SelectTrigger className="w-full min-w-0" aria-label={label + ': ' + item.missing}>
                    <SelectValue placeholder={t('webDashboard.recovery.choose', 'Choose a replacement')} />
                  </SelectTrigger>
                  <SelectContent>
                    {item.allowNone ? <SelectItem value="none">{none}</SelectItem> : null}
                    {item.choices.map((choice) => (
                      <SelectItem key={choice} value={':' + choice}>
                        {choice}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>
      ) : null}
      {error || (check && 'error' in check) ? (
        <p role="alert" className="mt-3 text-sm wrap-anywhere text-po-red">
          {error || (check && 'error' in check && check.error)}
        </p>
      ) : null}
      {check && 'blockers' in check ? (
        <Button
          className="mt-4 w-full"
          variant="primary"
          data-testid="recovery-apply"
          disabled={busy || blockers.some((item) => !valueFor(item))}
          onClick={() => void apply()}
        >
          {busy
            ? t('webDashboard.session.waking', 'Waking…')
            : blockers.length
              ? t('webDashboard.recovery.apply', 'Apply and wake')
              : t('webDashboard.session.wakeSession', 'Wake session')}
        </Button>
      ) : null}
      <Button className="mt-2 w-full gap-2 text-po-dim" variant="ghost" disabled={busy || !check} onClick={onCheck}>
        <RefreshIcon aria-hidden className="size-4" />
        {t('webDashboard.recovery.recheck', 'Check again')}
      </Button>
    </section>
  );
}
