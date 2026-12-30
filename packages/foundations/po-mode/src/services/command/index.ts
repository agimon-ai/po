import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { formatMessage } from '@agimon-ai/po-core/locale';

import type {
  ModeActionAvailability,
  ModeActionDescriptor,
  ModeArguments,
  ModeCatalogService,
  ModeRecord,
  ModeSessionKind,
} from '../../schemas/mode';
import { presentMode } from '../projection';

export const MODE_COMMAND = 'mode';
export { MODE_COMMAND_DESCRIPTION } from '../../constants/command';
const REQUESTER_SOURCE = '@agimon-ai/po/mode-catalog/ui-command';

type NotificationLevel = 'info' | 'warning' | 'error';

export interface ModeCommandPrompter {
  select(title: string, options: readonly string[]): Promise<string | undefined>;
  input(title: string, message: string): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean | undefined>;
  notify(message: string, level: NotificationLevel): void | Promise<void>;
}

function isOn(record: ModeRecord): boolean {
  return record.state.activation !== 'inactive';
}

/** A catalog mode addressed the way a person types it: id, label, or id stem. */
export function matchMode(records: readonly ModeRecord[], query: string): ModeRecord | undefined {
  const needle = query.toLowerCase();
  return records.find(
    (record) =>
      record.descriptor.id.toLowerCase() === needle ||
      record.descriptor.label.toLowerCase() === needle ||
      record.descriptor.id.toLowerCase().split('.')[0] === needle,
  );
}

/** The actions a session of this kind can currently take on a mode. */
export function actionsFor(record: ModeRecord, kind: ModeSessionKind): ModeActionDescriptor[] {
  return record.descriptor.actions.filter((action) => {
    if (!action.contexts.includes(kind)) return false;
    const availability = record.state.actions.find((entry) => entry.id === action.id);
    return availability?.enabled !== false;
  });
}

async function promptArguments(
  ui: ModeCommandPrompter,
  action: ModeActionDescriptor,
  t: NonNullable<ExecuteModeCommandOptions['t']>,
  suggestions: ModeActionAvailability['suggestions'],
): Promise<ModeArguments | undefined> {
  const collected: ModeArguments = {};
  for (const parameter of action.parameters) {
    if (!parameter.required) continue;
    const title = `${action.label}: ${parameter.label}`;
    if (parameter.kind === 'boolean') {
      const value = await ui.confirm(title, parameter.description ?? '');
      if (value === undefined) return undefined;
      collected[parameter.name] = value;
      continue;
    }
    if (parameter.kind === 'enum') {
      const options = parameter.choices.map((choice) => choice.label);
      const picked = await ui.select(title, options);
      const choice = picked === undefined ? undefined : parameter.choices[options.indexOf(picked)];
      if (!choice) return undefined;
      collected[parameter.name] = choice.value;
      continue;
    }
    const suggestion =
      parameter.kind === 'string' ? suggestions?.find((entry) => entry.parameter === parameter.name) : undefined;
    const choices = suggestion?.choices;
    if (choices?.length) {
      const customLabel = t('mode.command.typeNew', 'Type a new {label}…', { label: parameter.label });
      // select returns display text, so reserve the custom entry and disambiguate
      // every collision, including labels that already contain a suffix.
      const used = new Set([customLabel]);
      const labels = choices.map((choice) => {
        let label = choice.label;
        let suffix = 2;
        while (used.has(label)) label = `${choice.label} (${suffix++})`;
        used.add(label);
        return label;
      });
      const picked = await ui.select(title, suggestion?.closed ? labels : [...labels, customLabel]);
      if (picked === undefined) return undefined;
      if (picked !== customLabel) {
        const choice = choices[labels.indexOf(picked)];
        if (!choice) return undefined;
        collected[parameter.name] = choice.value;
        continue;
      }
    }
    const raw = await ui.input(title, parameter.description ?? '');
    if (raw === undefined || raw === '') return undefined;
    if (parameter.kind === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        await ui.notify(
          t('mode.command.mustBeNumber', '{label} must be a number.', { label: parameter.label }),
          'warning',
        );
        return undefined;
      }
      collected[parameter.name] = value;
    } else {
      collected[parameter.name] = raw;
    }
  }
  return collected;
}

export interface ExecuteModeCommandOptions {
  t?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  catalog: ModeCatalogService | undefined;
  kind: ModeSessionKind;
  ui: ModeCommandPrompter;
  /** The device that sent the command, passed to the mode's action. */
  clientMetadata?: PoClientMetadata;
  readonly mediaRegistration?: PoHubMediaRegistration;
}

/** Runs the catalog command against an explicit interaction surface. */
export async function executeModeCommand(args: string, options: ExecuteModeCommandOptions): Promise<void> {
  const { catalog, kind, ui } = options;
  const t = options.t ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  if (!catalog) {
    await ui.notify(t('mode.command.unavailable', 'Modes are unavailable in this session.'), 'warning');
    return;
  }

  const records = catalog.list().map((record) => presentMode(record, t));
  const [modeQuery, actionQuery] = args.trim().split(/\s+/).filter(Boolean);

  let record: ModeRecord | undefined;
  if (modeQuery) {
    record = matchMode(records, modeQuery);
    if (!record) {
      const known =
        records.map((entry) => entry.descriptor.label.toLowerCase()).join(', ') || t('mode.command.none', 'none');
      await ui.notify(
        t('mode.command.noMatch', 'No mode matches "{query}". Available: {known}. Presets are selected with /preset.', {
          query: modeQuery,
          known,
        }),
        'warning',
      );
      return;
    }
  } else {
    const listed = records.filter((entry) => actionsFor(entry, kind).length > 0);
    if (listed.length === 0) {
      await ui.notify(t('mode.command.noModes', 'No modes are available in this session.'), 'info');
      return;
    }
    const labels = listed.map(
      (entry) => `${isOn(entry) ? '[x]' : '[ ]'} ${entry.descriptor.label}: ${entry.descriptor.description}`,
    );
    const on = listed.filter(isOn).length;
    const picked = await ui.select(t('mode.command.select', 'Modes ({count} on)', { count: on }), labels);
    if (picked === undefined) return;
    record = listed[labels.indexOf(picked)];
    if (!record) return;
  }

  const actions = actionsFor(record, kind);
  if (actions.length === 0) {
    // The mode already said why each action is unavailable. Repeating that
    // is the difference between a dead end and an explanation: "requires
    // an interactive session" tells a cockpit user to reach for the TUI,
    // where the bare sentence leaves them guessing.
    const reasons = [
      ...new Set(
        record.state.actions
          .map((entry) => entry.disabledReason)
          .filter((reason): reason is string => reason !== undefined && reason.length > 0),
      ),
    ];
    const because = reasons.length > 0 ? ` ${reasons.join(' ')}` : '';
    await ui.notify(
      t('mode.command.noActions', '{label} has no actions available in this session.{because}', {
        label: record.descriptor.label,
        because,
      }),
      'warning',
    );
    return;
  }

  let action: ModeActionDescriptor | undefined;
  if (actionQuery) {
    action = actions.find((entry) => entry.id.toLowerCase() === actionQuery.toLowerCase());
    if (!action) {
      const known = actions.map((entry) => entry.id).join(', ');
      await ui.notify(
        t('mode.command.noAction', 'No "{action}" action on {label}. Available: {known}.', {
          action: actionQuery,
          label: record.descriptor.label,
          known,
        }),
        'warning',
      );
      return;
    }
  } else if (actions.length === 1) {
    action = actions[0];
  } else {
    const labels = actions.map((entry) => `${entry.label}: ${entry.description}`);
    const picked = await ui.select(`${record.descriptor.label} (${record.state.activation})`, labels);
    if (picked === undefined) return;
    action = actions[labels.indexOf(picked)];
  }
  if (!action) return;

  const availability = record.state.actions.find((entry) => entry.id === action.id);
  const argumentsValue = await promptArguments(ui, action, t, availability?.suggestions);
  if (argumentsValue === undefined) return;

  try {
    const response = await catalog.invoke(
      {
        operationId: globalThis.crypto.randomUUID(),
        mode: {
          source: record.descriptor.source,
          id: record.descriptor.id,
          ownerGeneration: record.ownerGeneration,
          registrationId: record.registrationId,
        },
        actionId: action.id,
        arguments: argumentsValue,
      },
      REQUESTER_SOURCE,
      undefined,
      options.clientMetadata,
      options.mediaRegistration,
    );
    // The session switch cue owns progress. The returned mode is still the outgoing one.
    if (response.switchId) return;
    const state = response.mode.state;
    const detail = state.detail ? `: ${state.detail}` : '';
    await ui.notify(
      response.message ??
        t('mode.command.result', '{label} is {activation}{detail}.', {
          label: record.descriptor.label,
          activation: state.activation,
          detail,
        }),
      'info',
    );
  } catch (error) {
    await ui.notify(
      t('mode.command.failed', '{label} {action} failed: {error}', {
        label: record.descriptor.label,
        action: action.label,
        error: error instanceof Error ? error.message : String(error),
      }),
      'error',
    );
  }
}
