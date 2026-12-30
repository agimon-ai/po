import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PoProtocolError } from '@agimon-ai/po-core/protocol';
import type { ModeArguments, ModeDescriptor, ModeRecord } from '@agimon-ai/po-mode/mode';
import { Cause, Effect, Exit, Option } from 'effect';

import type { ModeEnableInput, ModeEnableResult, ModeNamespaceOptions, ModeOffer } from './type';

export type { ModeEnableInput, ModeEnableResult, ModeNamespaceOptions, ModeOffer } from './type';

const REQUESTER_SOURCE = '@agimon-ai/po/mode-catalog/codemode';
const MAX_REASON = 300;
const DEFAULT_REGISTRATION_WAIT_MS = 3_000;
const ENABLE_ACTIONS = ['activate', 'start'] as const;
const DISABLE_ACTIONS = ['deactivate', 'end'] as const;

const isActive = (record: ModeRecord): boolean =>
  record.state.activation === 'active' || record.state.activation === 'activating';

const findAction = (descriptor: ModeDescriptor, ids: readonly string[]) =>
  ids
    .map((id) => descriptor.actions.find((action) => (action.transition ?? action.id) === id))
    .find((action) => action !== undefined);

function parseArguments(value: unknown): ModeArguments | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('arguments must be an object of strings, numbers or booleans.');
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [, item] of entries)
    if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean')
      throw new Error('arguments must be an object of strings, numbers or booleans.');
  return Object.fromEntries(entries) as ModeArguments;
}

function enableInput(input: unknown): ModeEnableInput {
  const value = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const { id, reason, source, label, actionId, descriptorDigest } = value;
  if (typeof id !== 'string' || id.trim() === '') throw new Error('Pass { id: string }, a mode from modes.list.');
  if (typeof reason !== 'string' || reason.trim() === '')
    throw new Error('Pass { reason: string }: say why the task needs this mode.');
  for (const [name, item] of Object.entries({ source, label, actionId, descriptorDigest }))
    if (item !== undefined && typeof item !== 'string') throw new Error(name + ' must be a string.');
  const args = parseArguments(value['arguments']);
  return {
    id,
    reason: reason.length > MAX_REASON ? reason.slice(0, MAX_REASON - 1) + '\u2026' : reason,
    ...(args === undefined ? {} : { arguments: args }),
    ...(source === undefined ? {} : { source: source as string }),
    ...(label === undefined ? {} : { label: label as string }),
    ...(actionId === undefined ? {} : { actionId: actionId as string }),
    ...(descriptorDigest === undefined ? {} : { descriptorDigest: descriptorDigest as string }),
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object' && value !== null)
    return (
      '{' +
      Object.keys(value)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

/** A durable fingerprint of what the person approves. Never includes ephemeral registration UUIDs. */
export async function modeDescriptorDigest(descriptor: ModeDescriptor): Promise<string> {
  const { label, description, activationSummary, actions, agentRequestable } = descriptor;
  const bytes = new TextEncoder().encode(
    canonical({ label, description, activationSummary, actions, agentRequestable }),
  );
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function unavailableReason(record: ModeRecord): string | undefined {
  if (record.descriptor.agentRequestable !== true) return 'The person turns this mode on themselves.';
  const action = findAction(record.descriptor, ENABLE_ACTIONS);
  if (!action || !action.contexts.includes('headless')) return 'This mode cannot be turned on here.';
  const available = record.state.actions.find((item) => item.id === action.id);
  if (available && !available.enabled) return available.disabledReason ?? 'This mode cannot be turned on now.';
  return undefined;
}

/** Modes in this session, with whether the agent may ask to turn each on. Reads only. */
export function listModes(options: ModeNamespaceOptions): ModeOffer[] {
  return options.catalog.list().map((record) => {
    const reason = unavailableReason(record);
    return {
      id: record.descriptor.id,
      label: record.descriptor.label,
      description: record.descriptor.description,
      active: isActive(record),
      approvable: reason === undefined && !isActive(record),
      ...(record.descriptor.activationSummary === undefined
        ? {}
        : { activationSummary: record.descriptor.activationSummary }),
      ...(reason === undefined ? {} : { unavailableReason: reason }),
    };
  });
}

function findRecord(options: ModeNamespaceOptions, id: string, source?: string): ModeRecord | undefined {
  return options.catalog
    .list()
    .find(({ descriptor }) => descriptor.id === id && (source === undefined || descriptor.source === source));
}

function requestableRecord(options: ModeNamespaceOptions, id: string): ModeRecord {
  const record = findRecord(options, id);
  if (!record) throw new Error('No mode named ' + id + ' is available. Use modes.list to find one.');
  const reason = unavailableReason(record);
  if (reason) throw new Error(id + ': ' + reason);
  return record;
}

/** Waits for the mode owner to register again after a restart, up to the configured bound. */
async function waitForRecord(
  options: ModeNamespaceOptions,
  id: string,
  source: string,
  signal: AbortSignal,
): Promise<ModeRecord | undefined> {
  const found = findRecord(options, id, source);
  if (found) return found;
  const program = Effect.callback<ModeRecord | undefined>((resume) => {
    const unsubscribe = options.catalog.subscribe(() => {
      const record = findRecord(options, id, source);
      if (record) {
        unsubscribe();
        resume(Effect.succeed(record));
      }
    });
    return Effect.sync(unsubscribe);
  }).pipe(Effect.timeoutOption(options.registrationWaitMs ?? DEFAULT_REGISTRATION_WAIT_MS));
  const exit = await options.invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return Option.getOrUndefined(exit.value);
  if (Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
  throw Cause.squash(exit.cause);
}

const formatArguments = (args: ModeArguments | undefined): string | undefined => {
  const text = Object.entries(args ?? {})
    .map(([key, value]) => key + ': ' + String(value))
    .join(', ');
  if (text === '') return undefined;
  // safety-cap: approval card UI detail preview bound
  return text.length > MAX_REASON ? text.slice(0, MAX_REASON - 1) + '\u2026' : text;
};

/**
 * The complete arguments for the card body, so the person sees the exact action
 * even when the details preview is cut at MAX_REASON (for example a goal
 * objective with its Definition of Done). Undefined when the preview is complete.
 */
const fullArguments = (args: ModeArguments | undefined): string | undefined => {
  const entries = Object.entries(args ?? {});
  const text = entries.map(([key, value]) => key + ': ' + String(value)).join(', ');
  if (text.length <= MAX_REASON && !Object.hasOwn(args ?? {}, 'definitionOfDone')) return undefined;
  return entries
    .map(([key, value]) => {
      const lines = String(value).split(/\r?\n/u);
      return lines.length > 1 ? key + ':\n' + lines.join('\n') : key + ': ' + lines[0];
    })
    .join('\n\n');
};

function createEnableApproval(options: ModeNamespaceOptions): PoApprovalPolicy {
  return {
    requirement: 'human',
    conflictKey: (input) => 'mode:' + enableInput(input).id,
    applies(input) {
      const record = findRecord(options, enableInput(input).id);
      return !(record && isActive(record));
    },
    async resolve([input]) {
      const parsed = enableInput(input);
      const record = requestableRecord(options, parsed.id);
      const action = findAction(record.descriptor, ENABLE_ACTIONS);
      return [
        {
          id: record.descriptor.id,
          source: record.descriptor.source,
          label: record.descriptor.label,
          actionId: action?.id,
          descriptorDigest: await modeDescriptorDigest(record.descriptor),
          reason: parsed.reason,
          ...(parsed.arguments === undefined ? {} : { arguments: parsed.arguments }),
        },
      ];
    },
    describe(input) {
      const pinned = enableInput(input);
      const record = findRecord(options, pinned.id, pinned.source);
      const label = pinned.label ?? record?.descriptor.label ?? pinned.id;
      const args = formatArguments(pinned.arguments);
      const full = fullArguments(pinned.arguments);
      return {
        source: 'Modes',
        title: 'Turn on ' + label + ' mode for this session',
        summary:
          'The agent asks to turn on ' +
          label +
          ' mode in this session only. Other sessions do not change, and you can turn it off at any time.',
        details: [
          { label: 'Mode', value: label },
          ...(record?.descriptor.activationSummary
            ? [{ label: 'What changes', value: record.descriptor.activationSummary }]
            : []),
          { label: 'Reason', value: pinned.reason },
          ...(args === undefined ? [] : [{ label: 'Arguments', value: args }]),
          { label: 'Scope', value: 'This session only' },
        ],
        ...(full === undefined ? {} : { content: 'Arguments:\n\n' + full }),
      };
    },
  };
}

/** Turning this mode off ends access the person approved, so the agent has to ask. Other modes need no approval. */
const COMPUTER_USE_MODE = 'computer-use';

function createDisableApproval(options: ModeNamespaceOptions): PoApprovalPolicy {
  return {
    requirement: 'human',
    conflictKey: 'mode-off:' + COMPUTER_USE_MODE,
    applies(input) {
      if ((input as { id?: unknown } | null)?.id !== COMPUTER_USE_MODE) return false;
      const record = findRecord(options, COMPUTER_USE_MODE);
      return !!record && isActive(record);
    },
    describe: () => ({
      source: 'Modes',
      title: 'Turn off Computer Use for this session',
      summary: 'Po will lose any access to your computer until you approve it again. Decline to keep it.',
    }),
  };
}

export function createModeNamespace(options: ModeNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'modes',
    // enable asks the person and changes only this session's modes.
    access: { caller: 'main', effect: 'session', members: { list: { effect: 'read' } } },
    summary:
      'List session modes, ask the person to turn on one the agent may request (Help, Plan, Goal), or turn one off.',
    declarations: `declare const modes: {
  /** Modes in this session. approvable means modes.enable may ask the person to turn it on now; unavailableReason says why not. */
  list(): Promise<{ id: string; label: string; description: string; active: boolean; approvable: boolean; activationSummary?: string; unavailableReason?: string }[]>;
  /** Asks the person, then turns the mode on in this session only. reason is shown on the card (300 chars max). Pass arguments a mode needs, such as { flavor } for plan or { objective } for goal. Main agent only. */
  enable(input: { id: string; reason: string; arguments?: Record<string, string | number | boolean> }): Promise<{ id: string; active: boolean; switchId?: string; message?: string }>;
  /** Turns a mode off in this session. No approval, except computer-use, which asks the person. Main agent only. */
  disable(input: { id: string }): Promise<{ id: string; active: boolean }>;
};`,
    approval: { enable: createEnableApproval(options), disable: createDisableApproval(options) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Modes namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        if (disposed) throw new Error('Modes namespace run is disposed.');
        run.signal.throwIfAborted();
      };
      const invoke = (record: ModeRecord, actionId: string, args: ModeArguments) =>
        options.catalog.invoke(
          {
            operationId: crypto.randomUUID(),
            mode: {
              source: record.descriptor.source,
              id: record.descriptor.id,
              ownerGeneration: record.ownerGeneration,
              registrationId: record.registrationId,
            },
            actionId,
            arguments: args,
          },
          REQUESTER_SOURCE,
          run.signal,
        );
      return {
        async list(): Promise<ModeOffer[]> {
          check();
          return listModes(options);
        },
        async enable(input: unknown): Promise<ModeEnableResult> {
          if (run.caller !== 'main') throw new Error('Only the main agent can turn on a mode.');
          const pinned = enableInput(input);
          check();
          if (!pinned.source || !pinned.actionId || !pinned.descriptorDigest)
            throw new Error(pinned.id + ' was never approved. Call modes.enable and wait for the person.');
          const record = await waitForRecord(options, pinned.id, pinned.source, run.signal);
          check();
          if (!record)
            throw new Error(pinned.id + ' mode did not come back after a restart. Ask again once modes.list shows it.');
          if (isActive(record)) return { id: pinned.id, active: true };
          if (record.descriptor.agentRequestable !== true)
            throw new Error(pinned.id + ' mode can no longer be requested by the agent.');
          if ((await modeDescriptorDigest(record.descriptor)) !== pinned.descriptorDigest)
            throw new Error(pinned.id + ' mode changed since it was approved. Ask again so the person sees it.');
          const available = record.state.actions.find((item) => item.id === pinned.actionId);
          if (!available || !available.enabled)
            throw new Error(
              pinned.id +
                ' mode cannot be turned on now' +
                (available?.disabledReason ? ': ' + available.disabledReason : '.'),
            );
          check();
          try {
            const response = await invoke(record, pinned.actionId, pinned.arguments ?? {});
            return {
              id: pinned.id,
              active: isActive(response.mode),
              ...(response.switchId === undefined ? {} : { switchId: response.switchId }),
              ...(response.message === undefined ? {} : { message: response.message }),
            };
          } catch (error) {
            if (error instanceof PoProtocolError)
              throw new Error(pinned.id + ' mode did not turn on: ' + error.message);
            throw error;
          }
        },
        async disable(input: unknown) {
          if (run.caller !== 'main') throw new Error('Only the main agent can turn off a mode.');
          const { id } = (typeof input === 'object' && input !== null ? input : {}) as { id?: unknown };
          if (typeof id !== 'string' || id.trim() === '')
            throw new Error('Pass { id: string }, a mode from modes.list.');
          check();
          const record = findRecord(options, id);
          if (!record) throw new Error('No mode named ' + id + ' is available. Use modes.list to find one.');
          if (!isActive(record)) return { id, active: false };
          const action = findAction(record.descriptor, DISABLE_ACTIONS);
          if (!action) throw new Error(id + ' mode cannot be turned off here.');
          const response = await invoke(record, action.id, {});
          return { id, active: isActive(response.mode) };
        },
      };
    },
  };
}
