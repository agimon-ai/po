import type { SessionSwitchStatus } from '@agimon-ai/po-core/headless';
import {
  isPoProtocolError,
  refusedSetting,
  type SessionSwitchRef,
  type ThinkingLevel,
} from '@agimon-ai/po-core/sessionProtocol';
import { pluginApiUrl, sessionApiAddress, type ApiTransport } from '@agimon-ai/po-core/web';
import { parseProfileCatalog } from '@agimon-ai/po-web-components/text';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import type { Store } from '@tanstack/store';
import { Deferred, Effect } from 'effect';

import { newClientRequestId } from './commands';
import { clampThinking, selectEffectiveSettings } from './sessionLifecycleSelectors';
import type { SessionState } from './sessionModel';

export type OptionAxis = 'preset' | 'profile' | 'domains';
type ModelAxis = 'model' | 'thinking' | 'fast';
type Option = { id: string; label: string; description?: string; removed?: boolean };
type Intent = {
  values: string[];
  requestId: string;
  switchId?: string;
  axisRevision: number;
  state: 'waiting' | 'sending' | 'admitted' | 'confirming';
};
type Admission = { id: string; status: string; reason?: string; winners?: SessionSwitchStatus['winners'] };
export interface SettingClientState {
  enabled: boolean;
  connected: boolean;
  pending: Record<string, string>;
  errors: Record<string, string>;
  intents: Record<string, Intent>;
  options: Partial<Record<OptionAxis, { items: Option[]; loading: boolean; error?: string }>>;
  capabilities?: { model: string; levels: string[]; fast: boolean };
}
const blank = (): SettingClientState => ({
  enabled: false,
  connected: false,
  pending: {},
  errors: {},
  intents: {},
  options: {},
});
const webRequest: ApiTransport = (input, init) => browserTransport.fetch(input, init);
const notApplied = 'Not applied. Pick again.';
const offline = 'Reconnect to change settings.';
const uncertain = 'Could not confirm the change. Check settings before sending.';
const changed = 'Changed on another device';
const modelAxes: ModelAxis[] = ['model', 'thinking', 'fast'];
function modelId(model: string) {
  const index = model.indexOf('/');
  return { provider: model.slice(0, index), id: model.slice(index + 1) };
}
const publicReasons = new Set([
  'Unknown profile',
  'Unknown preset',
  'Unknown domain',
  'Requested model is unavailable.',
  'Unsupported thinking level.',
  'Fast mode requires an OpenAI Codex model',
  'Session selection changed before dispatch.',
  'Settings could not be applied.',
  'Could not save settings status.',
  'Queued settings were interrupted.',
  'Settings request was rejected.',
  'Settings change was interrupted.',
  'Stale switch. Select settings again.',
]);
function safe(reason: unknown) {
  return typeof reason === 'string' && publicReasons.has(reason) ? reason : notApplied;
}

export function validWinners(value: unknown): value is NonNullable<SessionSwitchStatus['winners']> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([axis, winner]) =>
        /^(model|thinking|fast|preset|domains|profile|mode:.+)$/u.test(axis) &&
        typeof winner?.requestId === 'string' &&
        Number.isSafeInteger(winner.revision) &&
        winner.revision >= 0,
    )
  );
}
function setKey<T>(map: Record<string, T>, key: string, value?: T) {
  const next = { ...map };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

type Job = {
  requestId: string;
  keys: string[];
  run: (ref: SessionSwitchRef) => Promise<Admission>;
  done: Deferred.Deferred<boolean>;
  resolve: (ok: boolean) => void;
  revisions: Record<string, number>;
};
const clients = new Map<string, SettingClient>();
export function settingClientFor(id: string, store?: Store<SessionState>) {
  let client = clients.get(id);
  if (!client && store) {
    client = new SettingClient(id, store);
    clients.set(id, client);
  }
  return client;
}
export function dropSettingClients(id?: string) {
  for (const [key, client] of clients)
    if (id === undefined || key === id) {
      client.disconnect();
      clients.delete(key);
    }
}

/** Owned by the qualified session, never by an open menu or a mounted composer. */
export class SettingClient {
  private ref?: SessionSwitchRef;
  private epoch = 0;
  private running = new Map<string, Job>();
  private waiting = new Map<string, Job>();
  private generations = new Map<string, number>();
  private revisions: Record<string, number> = {};
  private capabilityKey?: string;
  private lookup?: ReturnType<SessionSwitchRef['modelCapabilities']>;
  private unsubscribe?: () => void;
  private blocked = new Map<string, string>();
  private negotiating = false;
  private answerKey?: string;
  private dialogId?: string;
  constructor(
    private id: string,
    private store: Store<SessionState>,
  ) {}
  private get state() {
    return this.store.state.settingClient ?? blank();
  }
  private update(patch: Partial<SettingClientState>) {
    this.store.setState((state) => ({ ...state, settingClient: { ...(state.settingClient ?? blank()), ...patch } }));
  }
  private signal(key: string, pending?: string, error?: string) {
    this.update({ pending: setKey(this.state.pending, key, pending), errors: setKey(this.state.errors, key, error) });
  }
  private finish(key: string, error?: string) {
    this.update({
      intents: setKey(this.state.intents, key),
      pending: setKey(this.state.pending, key),
      errors: setKey(this.state.errors, key, error),
    });
  }
  connect(get: () => Promise<SessionSwitchRef>) {
    this.disconnect();
    const epoch = this.epoch;
    this.negotiating = true;
    // Fail closed while discovering the sidecar. Only an explicit not_found negotiates legacy commands.
    this.update({ enabled: true, connected: false });
    void get()
      .then((ref) => {
        if (epoch !== this.epoch) {
          ref.release();
          return;
        }
        this.negotiating = false;
        this.ref = ref;
        this.update({ connected: true, enabled: true, errors: setKey(this.state.errors, 'recovery') });
        this.reconcile(this.store.state.settingsSwitch);
        const subscription = this.store.subscribe(() => this.observe());
        this.unsubscribe = () => subscription.unsubscribe();
        this.capabilities();
        for (const requestId of new Set(
          Object.values(this.state.intents)
            .filter((i) => i.state === 'confirming')
            .map((i) => i.requestId),
        )) {
          void ref
            .outcome({ requestId })
            .then((outcome) => {
              if (epoch === this.epoch) this.ack(requestId, outcome ?? { id: '', status: 'rejected' });
            })
            .catch(() => {
              if (epoch === this.epoch) this.update({ errors: { ...this.state.errors, recovery: uncertain } });
            });
        }
      })
      .catch((error) => {
        if (epoch !== this.epoch) return;
        this.negotiating = false;
        // Never silently bypass an uncertain or refused admission on a downgraded route.
        const legacy = error?.code === 'not_found' && !this.blocked.size && !Object.keys(this.state.intents).length;
        this.update({ connected: legacy, enabled: !legacy, errors: legacy ? {} : { recovery: offline } });
      });
    return () => {
      if (epoch === this.epoch) this.disconnect();
    };
  }
  disconnect() {
    this.epoch++;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.capabilityKey = undefined;
    this.lookup = undefined;
    if (this.answerKey) this.signal(this.answerKey);
    this.answerKey = undefined;
    this.dialogId = undefined;
    this.negotiating = false;
    this.ref?.release();
    this.ref = undefined;
    for (const job of this.waiting.values()) {
      job.resolve(false);
      this.ack(job.requestId, { status: 'rejected', id: '' });
    }
    for (const job of this.running.values()) {
      job.resolve(false);
      this.confirming(job.requestId);
    }
    this.running.clear();
    this.waiting.clear();
    if (this.store.state.settingClient) {
      const options = { ...this.state.options };
      for (const axis of Object.keys(options) as OptionAxis[]) {
        const list = options[axis];
        if (list?.loading) options[axis] = { ...list, loading: false, error: offline };
      }
      this.update({ connected: false, options, pending: setKey(this.state.pending, 'recovery') });
    }
  }
  private observe() {
    if (this.answerKey) {
      const id = this.store.state.dialog?.id;
      if (this.dialogId && !id) {
        const key = this.answerKey;
        this.answerKey = undefined;
        this.dialogId = undefined;
        this.signal(key);
      } else this.dialogId = id;
    }
    this.capabilities();
  }
  private capabilities() {
    const ref = this.ref;
    if (!ref) return;
    const model = selectEffectiveSettings(this.store.state).values.model?.[0];
    if (model === this.capabilityKey) return;
    this.capabilityKey = model;
    const epoch = this.epoch;
    const reason = this.state.errors.thinking;
    this.update({
      capabilities: undefined,
      ...(reason?.startsWith('Adjusted') || reason === 'Could not load model capabilities.'
        ? { errors: setKey(this.state.errors, 'thinking') }
        : {}),
    });
    this.lookup = undefined;
    if (!model) return;
    const lookup = ref.modelCapabilities(modelId(model));
    this.lookup = lookup;
    void this.lookup
      .then(({ thinkingLevels, fast }) => {
        if (epoch !== this.epoch || this.lookup !== lookup) return;
        const levels: string[] = [...thinkingLevels];
        const level = selectEffectiveSettings(this.store.state).values.thinking?.[0];
        this.update({ capabilities: { model, levels, fast } });
        if (!this.state.errors.thinking && level && levels.length && !levels.includes(level))
          this.update({ errors: { ...this.state.errors, thinking: 'Adjusted for ' + model } });
      })
      .catch(() => {
        if (epoch === this.epoch && this.lookup === lookup && !this.state.errors.thinking)
          this.update({ errors: { ...this.state.errors, thinking: 'Could not load model capabilities.' } });
      });
  }
  private confirming(requestId: string) {
    for (const [key, intent] of Object.entries(this.state.intents))
      if (intent.requestId === requestId) {
        this.update({ intents: setKey(this.state.intents, key, { ...intent, state: 'confirming' }) });
        this.signal(key, 'Confirming…');
      }
  }
  reconcile(change?: SessionSwitchStatus) {
    if (!change) return;
    for (const [key, winner] of Object.entries(change.winners ?? {}))
      this.revisions[key] = Math.max(this.revisions[key] ?? 0, winner.revision);
    for (const [key, i] of Object.entries(this.state.intents)) {
      const winner = change.winners?.[key];
      if (winner?.requestId !== i.requestId) {
        if (winner && winner.revision > i.axisRevision && i.state === 'admitted') this.finish(key, changed);
        continue;
      }
      if (change.queued && (!i.switchId || change.queued.id === i.switchId)) continue;
      if (change.phase === 'failed' && (!change.failedAxes || change.failedAxes.includes(key)))
        this.finish(key, safe(change.reason));
      else if (change.phase === 'complete' || change.phase === 'failed' || change.resolution === 'dismissed')
        this.finish(key, this.state.errors[key]?.startsWith('Adjusted') ? this.state.errors[key] : undefined);
    }
  }
  private ack(requestId: string, result: Admission) {
    for (const [key, i] of Object.entries(this.state.intents))
      if (i.requestId === requestId) {
        const revision = result.winners?.[key]?.revision ?? i.axisRevision;
        if (result.status === 'rejected') {
          // A refused toggle restores the visible switch. A rejected selection still needs a replacement before dispatch.
          if (refusedSetting(key) === 'repick') this.blocked.set(key, safe(result.reason));
          this.finish(key, safe(result.reason));
          continue;
        }
        this.revisions[key] = Math.max(this.revisions[key] ?? 0, revision);
        if (result.status === 'unchanged' || result.status === 'superseded') {
          this.finish(key, result.status === 'superseded' ? changed : undefined);
          continue;
        }
        this.update({
          intents: setKey(this.state.intents, key, {
            ...i,
            state: 'admitted',
            switchId: result.id,
            axisRevision: revision,
          }),
        });
        this.signal(
          key,
          'Applying…',
          this.state.errors[key]?.startsWith('Adjusted') ? this.state.errors[key] : undefined,
        );
      }
    this.reconcile(this.store.state.settingsSwitch);
  }
  /** Different keys can admit concurrently, but a lane sends its latest replacement only after admission. */
  private start(lane: string, job: Job) {
    const ref = this.ref;
    if (!ref) return;
    this.running.set(lane, job);
    for (const key of job.keys) {
      const i = this.state.intents[key];
      if (i?.requestId === job.requestId)
        this.update({ intents: setKey(this.state.intents, key, { ...i, state: 'sending' }) });
    }
    void job
      .run(ref)
      .then((result) => {
        if (this.running.get(lane) !== job) return;
        for (const key of job.keys) {
          const winner = result.winners?.[key];
          if (winner?.requestId === job.requestId) job.revisions[key] = winner.revision;
        }
        this.ack(job.requestId, result);
        job.resolve(!['rejected', 'superseded'].includes(result.status));
      })
      .catch(() => {
        if (this.running.get(lane) === job) {
          this.confirming(job.requestId);
          // A network failure is not an admission. Do not let a waiting write overtake it.
          const next = this.waiting.get(lane);
          if (next) {
            this.waiting.delete(lane);
            this.ack(next.requestId, { id: '', status: 'rejected' });
            next.resolve(false);
          }
          job.resolve(false);
        }
      })
      .finally(() => {
        if (this.running.get(lane) !== job) return;
        this.running.delete(lane);
        const next = this.waiting.get(lane);
        if (next) {
          this.waiting.delete(lane);
          this.start(lane, next);
        }
      });
  }
  private enqueue(
    lane: string,
    values: Record<string, string[]>,
    run: (requestId: string, ref: SessionSwitchRef) => Promise<Admission>,
  ) {
    if (!this.ref) {
      this.signal(lane, undefined, offline);
      return;
    }
    const requestId = newClientRequestId();
    const keys = Object.keys(values);
    const done = Deferred.makeUnsafe<boolean>();
    const resolve = (ok: boolean) => {
      Deferred.doneUnsafe(done, Effect.succeed(ok));
    };
    const job: Job = { requestId, keys, done, resolve, revisions: {}, run: (ref) => run(requestId, ref) };
    this.waiting.get(lane)?.resolve(false);
    this.waiting.set(lane, job);
    const { intents, pending, errors } = this.state;
    const patch = { intents: { ...intents }, pending: { ...pending }, errors: { ...errors } };
    for (const key of keys) {
      this.blocked.delete(key);
      patch.intents[key] = { values: values[key], requestId, state: 'waiting', axisRevision: this.revisions[key] ?? 0 };
      patch.pending[key] = 'Applying…';
      delete patch.errors[key];
    }
    this.update(patch);
    if (!this.running.has(lane)) {
      this.waiting.delete(lane);
      this.start(lane, job);
    }
  }
  model(axis: ModelAxis, value: string) {
    if (!this.ref) return;
    const values: Record<string, string[]> = {};
    if (axis === 'model') {
      const { agent, fastMode } = this.store.state;
      values.fast = [String(fastMode)];
      if (agent?.thinkingLevel) values.thinking = [agent.thinkingLevel];
      else this.finish('thinking');
    } else
      for (const key of modelAxes) {
        const i = this.state.intents[key];
        if (i) values[key] = i.values;
      }
    values[axis] = [value];
    this.enqueue('model', values, async (requestId, ref) => {
      const model = values.model?.[0];
      let level = values.thinking?.[0];
      let fast = values.fast?.[0];
      if (model) {
        const caps = await (
          this.capabilityKey === model && this.lookup ? this.lookup : ref.modelCapabilities(modelId(model))
        ).catch(() => undefined);
        if (!caps) return { id: '', status: 'rejected', reason: 'Requested model is unavailable.' };
        if (this.ref !== ref) throw new Error(offline);
        if (level) level = clampThinking(level, caps.thinkingLevels);
        if (!caps.fast) fast = 'false';
      }
      try {
        return await ref.setModelSettings({
          requestId,
          ...(model ? { model: modelId(model) } : {}),
          ...(level ? { thinkingLevel: level as ThinkingLevel } : {}),
          ...(fast ? { fast: fast === 'true' } : {}),
        });
      } catch (error) {
        if (
          (isPoProtocolError(error) && (error.reason === 'settings_rejected' || error.code === 'forbidden')) ||
          (error instanceof Error && safe(error.message) !== notApplied)
        )
          return { status: 'rejected', id: '', reason: error.message };
        throw error;
      }
    });
  }
  pick(axis: OptionAxis | 'mode', values: string[], request: ApiTransport = webRequest, mode?: string) {
    const key = axis === 'mode' ? 'mode:' + mode : axis;
    const payload =
      axis === 'mode'
        ? { mode, action: values.length ? 'activate' : 'deactivate' }
        : { [axis]: axis === 'domains' ? values : (values[0] ?? null) };
    this.enqueue(key, { [key]: values }, async (requestId) => {
      const response = await request(
        pluginApiUrl(sessionApiAddress(this.id), axis === 'mode' ? 'modes' : axis, '/pick'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, requestId }),
        },
      );
      const body = await response.json();
      if (!response.ok) return { status: 'rejected', id: '', reason: body.error };
      if (
        !['accepted', 'unchanged'].includes(body.status) ||
        typeof body.id !== 'string' ||
        (body.winners !== undefined && !validWinners(body.winners))
      )
        throw new Error(uncertain);
      return body;
    });
  }
  async options(axis: OptionAxis, request: ApiTransport = webRequest) {
    const epoch = this.epoch;
    const gen = (this.generations.get(axis) ?? 0) + 1;
    this.generations.set(axis, gen);
    const previous = this.state.options[axis]?.items ?? [];
    const update = (items: Option[], loading: boolean, error?: string) => {
      if (epoch === this.epoch && gen === this.generations.get(axis))
        this.update({ options: { ...this.state.options, [axis]: { items, loading, error } } });
    };
    update(previous, true);
    try {
      const response = await request(
        pluginApiUrl(sessionApiAddress(this.id), axis, axis === 'profile' ? '/profiles' : '/options'),
        { cache: 'no-store' },
      );
      if (!response.ok) throw new Error();
      const body = await response.json();
      const items: Option[] =
        axis === 'profile'
          ? parseProfileCatalog(body)?.profiles.map(({ name, identity }) => ({
              id: name,
              label: identity?.name ?? name,
              description: identity?.role,
            }))
          : body.options;
      if (
        !Array.isArray(items) ||
        !items.every(
          (item) =>
            typeof item?.id === 'string' &&
            typeof item.label === 'string' &&
            (item.description === undefined || typeof item.description === 'string'),
        )
      )
        throw new Error();
      const removed = previous
        .filter((old) => !items.some((item) => item.id === old.id))
        .map((old) => ({ ...old, removed: true }));
      update([...items, ...removed], false);
    } catch {
      update(previous, false, "Couldn't refresh");
    }
  }
  /** Snapshot before waiting. Only acknowledgements of picks shown at send time may advance this stamp. */
  async barrier() {
    if (this.negotiating || !this.ref) throw new Error(offline);
    const epoch = this.epoch;
    const displayedRevisions = { ...this.revisions };
    const jobs = [...new Map([...this.running, ...this.waiting]).values()];
    const ok = await Effect.runPromise(
      Effect.forEach(jobs, (job) => Deferred.await(job.done), { concurrency: 'unbounded' }),
    );
    if (
      epoch !== this.epoch ||
      ok.includes(false) ||
      this.blocked.size ||
      Object.values(this.state.intents).some((i) => i.state === 'confirming')
    )
      throw new Error(this.blocked.values().next().value ?? uncertain);
    for (const job of jobs) Object.assign(displayedRevisions, job.revisions);
    return { ref: this.ref, displayedRevisions };
  }
  get legacy() {
    return !this.negotiating && !this.state.enabled && this.state.connected;
  }
  async recover(action: 'retry' | 'dismiss' | 'confirm', id: string, withoutCompaction?: boolean) {
    const ref = this.ref;
    if (!ref || this.state.pending.recovery) return false;
    try {
      const operation =
        action === 'confirm'
          ? this.barrier().then(({ displayedRevisions }) => ref.confirmQueued({ id, displayedRevisions }))
          : ref[action]({
              id,
              requestId: newClientRequestId(),
              ...(action === 'retry' && withoutCompaction === true ? { withoutCompaction: true } : {}),
            });
      this.signal('recovery', 'Applying…');
      await operation;
      if (this.ref !== ref) return false;
      this.signal('recovery');
      return true;
    } catch {
      if (this.ref === ref) this.signal('recovery', undefined, 'Could not confirm the action. Check settings.');
      return false;
    }
  }
  answer(mode: string, run: () => Promise<boolean>) {
    if (!this.ref) return;
    const key = 'mode:' + mode;
    if (this.answerKey) this.signal(this.answerKey);
    this.answerKey = key;
    this.dialogId = undefined;
    this.signal(key, 'Waiting for your answer');
    const epoch = this.epoch;
    void run()
      .catch(() => false)
      .then((ok) => {
        if (this.epoch !== epoch || this.answerKey !== key || ok) return;
        this.answerKey = undefined;
        this.signal(key, undefined, notApplied);
      });
  }
}
