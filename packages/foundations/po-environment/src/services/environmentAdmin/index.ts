import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import type { EnvironmentSetting, SettingAddress } from '../../types/environmentContract';
import type { EnvironmentStore } from '../environmentStore';

const titles = {
  create: 'Create an environment?',
  rename: 'Rename this environment?',
  setPreference: 'Change the host preference?',
  setSetting: 'Change this environment setting?',
  resetSetting: 'Reset this environment setting?',
  retire: 'Retire this environment permanently?',
};
const impact = {
  create: 'Add an empty environment. No sign-ins or session selections are copied.',
  rename: 'Change the display name everywhere. The key and stored items stay the same.',
  setPreference: 'Sessions following the host preference will use this environment. Pinned sessions stay unchanged.',
  setSetting: 'Change this declared nonsecret setting. Default values also affect environments without an override.',
  resetSetting: 'Remove this override. Lookup can fall back to Default, or return no value.',
  retire: 'Permanently retire this unused environment. Its ID cannot be reused.',
};
type Action = keyof typeof impact;
interface Options {
  sessionId: string;
  signal: AbortSignal;
  store(): EnvironmentStore | undefined;
  assertHelp(): void;
}
function fields(input: unknown, names: string[]) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== names.length ||
    !names.every((name) => Object.hasOwn(input, name))
  )
    throw new Error('Use exactly the fields shown in discover.');
  return input as Record<string, unknown>;
}
function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value !== value.trim())
    throw new Error('Use a nonempty identifier or label without surrounding whitespace.');
  return value;
}
function address(input: Record<string, unknown>): SettingAddress {
  return { profileId: text(input.profileId), caller: text(input.caller), key: text(input.key) };
}
function setting(value: unknown): EnvironmentSetting {
  if (
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && value.length <= 4096)
  )
    return value;
  throw new Error('Use a nonsecret string, boolean or finite number.');
}
const settingFields = ['profileId', 'caller', 'key'];
const declarations = `interface Profile { id:string; key:string; label:string }
interface Catalog { revision:number; default:Profile; profiles:Profile[]; deleted:Profile[] }
interface Address { profileId:string; caller:string; key:string }
interface Setting { revision:number; value?:string|number|boolean }
declare const environmentAdmin: {
 /** Read the catalog and host preference. */
  list():Promise<Catalog>;
 /** Read a declared nonsecret override, without fallback. */
  inspect(input:Address):Promise<Setting>;
 /** Request a new environment. */
  create(input:{key:string;label:string}):Promise<Catalog>;
 /** Request a new display name. */
  rename(input:{profileId:string;label:string}):Promise<Catalog>;
 /** Request a new host preference. */
  setPreference(input:{profileId:string}):Promise<Catalog>;
 /** Request a declared nonsecret override. */
  setSetting(input:Address & {value:string|number|boolean}):Promise<Setting>;
 /** Remove a declared override. */
  resetSetting(input:Address):Promise<Setting>;
 /** Permanently retire an unused environment. */
  retire(input:{profileId:string}):Promise<Catalog>;
};`;

export function createEnvironmentAdminNamespace(options: Options): PoCodemodeNamespace {
  function current() {
    options.signal.throwIfAborted();
    options.assertHelp();
    const store = options.store();
    if (!store) throw new Error('Environment administration unavailable.');
    return store;
  }
  // Rebuild the full preview on replay. The store checks both revisions again in the write transaction.
  async function prepare(action: Action, input: unknown, signal: AbortSignal) {
    const store = current();
    const catalog = await store.snapshot(signal);
    const expectedRevision = catalog.revision;
    const base = {
      action,
      impact: impact[action],
      hostId: await store.hostIdentity(),
      sessionId: options.sessionId,
      expectedRevision,
    };
    if (action === 'create') {
      const data = fields(input, ['key', 'label']);
      const key = text(data.key),
        label = text(data.label);
      return {
        review: { ...base, key, label },
        commit: () => store.createProfile({ key, label, expectedRevision }, signal),
      };
    }
    const names =
      action === 'rename'
        ? ['profileId', 'label']
        : action === 'setSetting'
          ? [...settingFields, 'value']
          : action === 'resetSetting'
            ? settingFields
            : ['profileId'];
    const data = fields(input, names);
    const id = text(data.profileId);
    const target = catalog.profiles.find((p) => p.id === id);
    if (!target) throw new Error('Unknown environment. Read list() again.');
    const review = { ...base, target, preference: catalog.default };
    if (action === 'rename') {
      const label = text(data.label);
      return {
        review: { ...review, label },
        commit: () => store.updateProfile(id, { label, expectedRevision }, signal),
      };
    }
    if (action === 'setPreference') return { review, commit: () => store.setDefault(id, expectedRevision, signal) };
    if (action === 'retire') return { review, commit: () => store.deleteProfile(id, expectedRevision, signal) };
    const location = address(data);
    const value = action === 'setSetting' ? setting(data.value) : undefined;
    const before = await store.settings.read(location);
    return {
      review: { ...review, location, before, value: value ?? null },
      commit: () => store.settings.write(location, before.revision, value, expectedRevision),
    };
  }
  const actions = Object.keys(impact) as Action[];
  function policy(action: Action): PoApprovalPolicy {
    return {
      requirement: 'human',
      ownerOnly: true,
      conflictKey(input) {
        const { profileId, caller, key } = input as Record<string, unknown>;
        return JSON.stringify(['environmentAdmin', action, profileId, caller, key]);
      },
      async resolve(args) {
        if (args.length !== 1) throw new Error('Provide one input object.');
        const { review } = await prepare(action, args[0], options.signal);
        current();
        return [args[0], JSON.stringify(review, null, 2)];
      },
      describe(_input, context) {
        const content = context?.arguments[1];
        if (typeof content !== 'string') throw new Error('Missing environment review.');
        return {
          source: 'Environments',
          title: titles[action],
          summary: impact[action],
          content,
        };
      },
    };
  }
  return {
    name: 'environmentAdmin',
    summary: 'Help only: inspect environments and declared settings. Every change requires host owner approval.',
    declarations,
    approval: Object.fromEntries(actions.map((action) => [action, policy(action)])),
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Wrong session.');
      const lifetime = new AbortController();
      run.onDispose(() => lifetime.abort());
      const signal = AbortSignal.any([run.signal, options.signal, lifetime.signal]);
      function active() {
        signal.throwIfAborted();
        return current();
      }
      active();
      const members: Record<string, unknown> = Object.create(null);
      members.list = async (...args: unknown[]) => {
        if (args.length) throw new Error('list takes no arguments.');
        const result = await active().snapshot(signal);
        active();
        return result;
      };
      members.inspect = async (...args: unknown[]) => {
        if (args.length !== 1) throw new Error('Provide one setting address.');
        const result = await active().settings.read(address(fields(args[0], settingFields)));
        active();
        return result;
      };
      for (const action of actions)
        members[action] = async (...args: unknown[]) => {
          const store = active();
          if (
            run.caller !== 'main' ||
            run.background ||
            !run.approvedCall?.approvalId ||
            !run.approvedCall.strictArgs ||
            args.length !== 2
          )
            throw new Error('Main agent and exact owner approval required.');
          const { review, commit } = await prepare(action, args[0], signal);
          if (active() !== store || JSON.stringify(review, null, 2) !== args[1])
            throw new Error('Environment review changed. Request fresh approval.');
          const result = await commit();
          active();
          return result;
        };
      return members;
    },
  };
}
