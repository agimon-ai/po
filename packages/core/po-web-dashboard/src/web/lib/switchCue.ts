import type { SessionState, SwitchEntry, TimelineEntry } from './sessionModel';

export type SettingsChange = NonNullable<SessionState['settingsSwitch']>;

export function switchPending(change?: SettingsChange) {
  return !!change && change.phase !== 'failed' && change.phase !== 'complete';
}

/** A switch still needs the live notice while it is in progress or failed and unresolved. */
export function switchActionable(change?: SettingsChange): boolean {
  return switchPending(change) || (change?.phase === 'failed' && !change.resolution);
}

/** The live switch to show at the tail, unless history already has its row. */
export function liveSwitchNotice(
  change: SettingsChange | undefined,
  entries: readonly TimelineEntry[],
): SettingsChange | undefined {
  if (!change || !switchActionable(change)) return undefined;
  return entries.some((entry) => entry.kind === 'switch' && entry.switchId === change.id) ? undefined : change;
}

type Translate = (key: string, fallback: string, values?: Record<string, string>) => string;

function modeLabel(id: string, t: Translate): string {
  if (id === 'goal') return 'Goal';
  if (id === 'help') return 'Help';
  if (id === 'voice') return 'Voice';
  if (id === 'voice-auto') return t('sessionSwitch.mode.dailyWork', 'Daily Work');
  return id === 'plan' || id.startsWith('plan:') ? 'Plan' : id;
}

/** Plan sends both `plan` and `plan:<variant>`; one label covers both. */
function modeLabels(ids: readonly string[], t: Translate): string[] {
  return [...new Set(ids.map((id) => modeLabel(id, t)))];
}

export function switchTarget({ from, to }: SettingsChange, t: Translate, includeRemoved = false): string {
  const labels = Object.entries(to).flatMap(([axis, values]) => {
    if (axis === 'fast')
      return values[0] === 'true' ? t('sessionSwitch.fastOn', 'Fast on') : t('sessionSwitch.fastOff', 'Fast off');
    if (axis === 'thinking')
      return t('sessionSwitch.thinking', 'Thinking: {level}', {
        level: values.join(', '),
      });
    if (axis === 'mode') {
      const added = values.filter((id) => !from.mode?.includes(id));
      const removed = from.mode?.filter((id) => !values.includes(id)) ?? [];
      if (includeRemoved && added.length && removed.length)
        return [
          ...modeLabels(added, t),
          t('sessionSwitch.modeOff', '{name} off', {
            name: modeLabels(removed, t).join(', '),
          }),
        ];
      if (added.length) return modeLabels(added, t);
      if (removed.length)
        return t('sessionSwitch.modeOff', '{name} off', {
          name: modeLabels(removed, t).join(', '),
        });
      return modeLabels(values, t);
    }
    if (axis === 'profile' && !values.length) return t('sessionSwitch.noProfile', 'No profile');
    if (axis === 'domains' && !values.length) return t('sessionSwitch.noDomains', 'No domains');
    return values;
  });
  return labels.join(', ') || t('sessionSwitch.settings', 'New settings');
}

function failureDetails(change: SettingsChange, t: Translate) {
  const { from, actual } = change;
  const applied = Object.entries(from).filter(([key, values]) => {
    const read = actual?.[key as keyof typeof from];
    return read && (read.length !== values.length || values.some((id) => !read.includes(id)));
  });
  const partial = applied.length > 0;
  const keys = new Set(
    (change.failedAxes?.length ? change.failedAxes : Object.keys(change.to)).map((key) => key.split(':')[0]),
  );
  for (const [key] of applied) keys.add(key);
  const to = Object.fromEntries(Object.entries({ ...from, ...actual }).filter(([key]) => keys.has(key)));
  const current = switchTarget({ ...change, from: change.to, to }, t);
  return { partial, current };
}

function waitingCue(change: SettingsChange, t: Translate, heldCount?: number) {
  return !change.held || heldCount === 0
    ? undefined
    : heldCount === undefined
      ? t('sessionSwitch.messages', 'Messages waiting.')
      : heldCount === 1
        ? t('sessionSwitch.one', '1 message waiting.')
        : t('sessionSwitch.count', '{count} messages waiting.', {
            count: String(heldCount),
          });
}

export function failureCue(change: SettingsChange, t: Translate, heldCount?: number) {
  const target = switchTarget(change, t);
  const { partial, current } = failureDetails(change, t);
  const title = partial
    ? t('sessionSwitch.partial', 'Some settings changed.')
    : change.restored
      ? t('sessionSwitch.restart', 'A settings change was interrupted by a restart.')
      : t('sessionSwitch.failedTarget', 'Couldn’t switch to {target}.', {
          target,
        });
  const reason = change.persistenceFailed
    ? t('sessionSwitch.unsaved', 'Couldn’t save the settings status.')
    : change.restored
      ? undefined
      : change.reason;
  const detail = [
    t('sessionSwitch.current', 'Now using {current}.', { current }),
    reason,
    waitingCue(change, t, heldCount),
  ]
    .filter(Boolean)
    .join(' ');
  return { title, detail };
}

export function compactionCue(change: SettingsChange, t: Translate, heldCount?: number) {
  const target = switchTarget(change, t);
  const { current } = failureDetails(change, t);
  const added = change.to.mode?.filter((id) => !change.from.mode?.includes(id)) ?? [];
  const status =
    Object.keys(change.to).length === 1 && added.length === 1 && !change.actual?.mode?.includes(added[0])
      ? t('sessionSwitch.stillOff', '{name} is still off.', {
          name: modeLabel(added[0], t),
        })
      : t('sessionSwitch.current', 'Now using {current}.', { current });
  return {
    title: t('sessionSwitch.compactionTitle', 'Couldn’t switch to {target}', {
      target,
    }),
    detail: [
      t('sessionSwitch.compactionFailure', 'Po couldn’t compact this conversation.'),
      status,
      waitingCue(change, t, heldCount),
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export function switchDismissLabel(change: SettingsChange, t: Translate) {
  const { partial, current } = failureDetails(change, t);
  return partial
    ? t('sessionSwitch.sendCurrent', 'Send with these settings')
    : t('sessionSwitch.keep', 'Keep {current} and send', { current });
}

export function switchCue(change: SettingsChange, t: Translate, heldCount?: number) {
  if (change.queued && switchPending(change)) {
    const target = switchTarget({ ...change, to: { ...change.to, ...change.queued.to } }, t);
    return t('sessionSwitch.next', 'Switching to {target}…', { target });
  }
  const { from, to } = change;
  if (to.mode && Object.keys(to).length === 1) {
    const added = to.mode.filter((id) => !from.mode?.includes(id));
    const removed = from.mode?.filter((id) => !to.mode?.includes(id)) ?? [];
    if (added.length === 0 || removed.length === 0) {
      const name = modeLabels([...added, ...removed], t).join(', ');
      if (name && change.phase !== 'failed') {
        if (change.phase === 'complete')
          return added.length
            ? t('sessionSwitch.enabled', '{name} turned on', { name })
            : t('sessionSwitch.disabled', '{name} turned off', { name });
        const action = added.length
          ? t('sessionSwitch.enabling', 'Turning on {name}', { name })
          : t('sessionSwitch.disabling', 'Turning off {name}', { name });
        if (change.phase === 'waiting')
          return t('sessionSwitch.modeStep', '{action} · Applies after the current step', { action });
        if (change.phase === 'compacting')
          return t('sessionSwitch.modeCompacting', '{action} · Compacting context…', { action });
        return t('sessionSwitch.modeApplying', '{action} · Applying settings…', { action });
      }
    }
  }
  const target = switchTarget(change, t);
  switch (change.phase) {
    case 'waiting':
      return t('sessionSwitch.targetStep', 'Switching to {target} · Applies after the current step', { target });
    case 'compacting':
      return t('sessionSwitch.compacting', 'Switching to {target} · Compacting context…', { target });
    case 'applying':
      return t('sessionSwitch.applying', 'Switching to {target} · Applying settings…', { target });
    case 'complete':
      return t('sessionSwitch.complete', 'Switched to {target}', { target });
    case 'failed': {
      if (change.resolution) return t('sessionSwitch.resolved', 'Already resolved');
      if (change.actual || change.reason || change.held || change.restored || change.persistenceFailed) {
        const { title, detail } = failureCue(change, t, heldCount);
        return [title, detail].filter(Boolean).join(' ');
      }
      if (!change.retryable) return t('sessionSwitch.checkSettings', 'Check current settings before trying again.');
      return t('sessionSwitch.failed', 'Couldn’t switch to {target}. Current settings unchanged.', { target });
    }
  }
}

/** The history row text for a completed switch. */
export function switchHistoryCue(entry: Pick<SwitchEntry, 'switchId' | 'from' | 'to'>, t: Translate): string {
  return (
    switchCue(
      {
        id: entry.switchId,
        phase: 'complete',
        from: entry.from,
        to: entry.to,
        retryable: false,
      },
      t,
    ) ?? ''
  );
}
