import type { useT, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState, useSyncExternalStore } from 'react';

import type { AccountChange, EnvironmentSessionView } from '../../../../../types/environmentSettings';
import type { createEnvironmentSession } from './environmentSwitch';

type Controller = ReturnType<typeof createEnvironmentSession>;
type Translate = ReturnType<typeof useT>;
export function useEnvironment(controller: Controller, id: string | null) {
  const { environmentSession, attempts } = controller;
  function read() {
    return environmentSession.select(environmentSession.store.state, id);
  }
  function readAttempt() {
    return attempts.select(attempts.store.state, id);
  }
  const view = useSyncExternalStore(
    (listener) => {
      const sub = environmentSession.store.subscribe(listener);
      return () => sub.unsubscribe();
    },
    read,
    read,
  );
  const attempt = useSyncExternalStore(
    (listener) => {
      const sub = attempts.store.subscribe(listener);
      return () => sub.unsubscribe();
    },
    readAttempt,
    readAttempt,
  );
  return { view, attempt };
}
export function useEnvironmentChannel(
  controller: Controller,
  id: string | null,
  hold: WebPluginSlotProps['holdSessionChannels'],
) {
  useEffect(() => {
    if (id === null) return;
    const channel = controller.environmentChannel;
    return hold?.(id, (frame) => {
      if (frame.type !== channel.channel) return;
      const payload = channel.parse(frame.payload);
      if (payload !== null) channel.apply(id, payload);
    });
  }, [controller, id, hold]);
}
export interface SwitchProps {
  view: EnvironmentSessionView;
  attempt?: ReturnType<typeof useEnvironment>['attempt'];
  busy?: boolean;
  sessionId?: string;
  preview?: Controller['preview'];
  onPick?: (profileId: string | null, generation: number) => void;
  onCheck?: () => void;
  onManage?: (environmentId: string) => void;
  onClose?: () => void;
}
export function useSwitchModel(
  { view, attempt, onCheck, onPick, onManage, sessionId, preview }: SwitchProps,
  t: Translate,
) {
  const [choice, setChoice] = useState<{
    id: string | null;
    generation: number;
    sessionId?: string;
    recoveryScope?: string;
  }>();
  const phase = attempt?.phase;
  const generation = view.generation;
  const current = view.source === 'default' ? null : view.active?.id;
  const options = [
    ...(view.default
      ? [{ id: null, label: t('environment.switch.follow', 'Follow host · {name}', { name: view.default.label }) }]
      : []),
    ...view.profiles,
  ];
  const selected =
    choice?.recoveryScope === view.recoveryScope && choice?.sessionId === sessionId && choice?.generation === generation
      ? options.find((option) => option.id === choice?.id)
      : undefined;
  const targetId = selected ? (selected.id ?? view.default?.id) : undefined;
  const [result, setResult] = useState<{ choice: typeof choice; targetId: string; accounts: AccountChange[] }>();
  useEffect(() => {
    if (
      !choice ||
      choice.sessionId !== sessionId ||
      choice.generation !== generation ||
      !sessionId ||
      !preview ||
      !targetId
    )
      return;
    let active = true;
    const finish = (accounts: AccountChange[]) => {
      if (active) setResult({ choice, targetId, accounts });
      active = false;
    };
    const timeout = setTimeout(() => finish([]), 5000);
    void preview(sessionId, choice.id, generation, targetId).then(finish, () => finish([]));
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [choice, generation, sessionId, preview, targetId]);
  const accounts = result && result.choice === choice && result.targetId === targetId ? result.accounts : undefined;
  const loading = !!(selected && sessionId && targetId && preview && !accounts);
  const rows = options.map(({ id, label }) => ({
    id,
    label,
    current: id === current,
    selected: id === selected?.id,
    detail:
      id === current
        ? t('environment.switch.current', 'Current')
        : id === selected?.id
          ? t('environment.switch.selected', 'Selected')
          : id === null
            ? t('environment.switch.followDetail', 'Use the host selection as it changes')
            : id === 'default'
              ? t('environment.switch.fallback', 'Pin to the permanent fallback')
              : id === view.default?.id
                ? t('environment.switch.keep', 'Keep this pin even if the host changes')
                : t('environment.switch.pin', 'Pin to this session'),
    choose: () => {
      if (generation !== undefined) setChoice({ id, generation, sessionId, recoveryScope: view.recoveryScope });
    },
  }));
  const title = t('environment.switch.title', 'Session environment');
  if (phase === 'sending')
    return {
      title: t('environment.switch.switching', 'Switching environment...'),
      detail: t(
        'environment.switch.switchingDetail',
        'Applying the new environment to this session. Current work continues.',
      ),
      action: t('environment.switch.switching', 'Switching environment...'),
      submit: undefined,
    };
  if (phase === 'checking' || phase === 'unknown' || view.pending)
    return {
      title: t('environment.switch.checking', 'Checking environment...'),
      detail:
        phase === 'unknown'
          ? t('environment.switch.unknownStatus', 'Could not confirm the switch. Check status before switching again.')
          : t('environment.switch.wait', 'Checking whether the environment changed...'),
      action: t('environment.switch.check', 'Check status'),
      submit: phase === 'unknown' ? onCheck : undefined,
    };
  if (phase === 'forbidden')
    return { title, detail: t('environment.switch.denied', 'You cannot switch this session.') };
  if (
    phase === 'stale' ||
    (attempt?.phase === 'done' && generation !== undefined && generation > (attempt.generation ?? 0))
  )
    return {
      title,
      detail: t('environment.switch.stale', 'Environment changed elsewhere. Review the current selection.'),
    };
  if (attempt?.phase === 'done' && (generation === undefined || generation < (attempt.generation ?? 0)))
    return {
      title: t('environment.switch.checking', 'Checking environment...'),
      detail: t('environment.switch.wait', 'Checking whether the environment changed...'),
    };
  if (view.error)
    return { title, detail: t('environment.switch.error', 'Environments are unavailable. Reopen to check again.') };
  if (!view.active || generation === undefined || !view.source)
    return { title, detail: t('environment.switch.loading', 'Reading session environment...') };
  if (!rows.length) return { title, detail: t('environment.switch.empty', 'No environments available.') };
  const target = selected ? (selected.id ?? view.default?.id) : view.active.id;
  const profile = view.profiles.find(({ id }) => id === target);
  return {
    title,
    rows,
    manage: onManage && profile ? () => onManage(profile.id) : undefined,
    detail: [
      phase === 'busy'
        ? t('environment.switch.finish', 'This server could not switch right now. Try again shortly.')
        : phase === 'retry'
          ? t('environment.switch.notFound', 'No switch was recorded. Review the selection before retrying.')
          : t('environment.switch.impact', 'Only this session will change.'),
      !selected
        ? t('environment.switch.choosePreview', 'Choose an environment to compare saved sign-ins.')
        : loading
          ? t('environment.switch.comparing', 'Checking saved sign-ins...')
          : accounts?.length
            ? accounts
                .map(({ name, change, inherited }) => {
                  const impact = {
                    same: t('environment.switch.same', 'Same sign-in'),
                    different: t('environment.switch.different', 'Different account'),
                    added: t('environment.switch.added', 'Saved sign-in available'),
                    removed: t('environment.switch.removed', 'No saved sign-in'),
                    unknown: t('environment.switch.unknown', 'Account not confirmed'),
                  }[change];
                  return (
                    name +
                    ': ' +
                    impact +
                    (inherited ? ' ' + t('environment.switch.inherited', 'from Default') : '') +
                    '.'
                  );
                })
                .join(' ')
            : t('environment.switch.unconfirmed', 'Account changes could not be confirmed. Check accounts in Context.'),
    ].join(' '),
    action:
      phase === 'retry'
        ? t('environment.switch.retry', 'Retry')
        : selected
          ? t('environment.switch.confirm', 'Switch to {name}', { name: selected.label })
          : t('environment.switch.switch', 'Switch'),
    submit: !loading && selected && selected.id !== current ? () => onPick?.(selected.id, generation) : undefined,
  };
}
