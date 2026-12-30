import { formatMessage } from '@agimon-ai/po-core/locale';

import { PO_MODE_ENTRY_TYPE } from '../../schemas/mode';
import type {
  ModeCatalogSnapshot,
  ModeProjection,
  ModeRecordProjection,
  ModeSessionKind,
  ModeRecord,
} from '../../schemas/mode';

/** Translate explicitly keyed descriptor copy and omit internal keys from presentation. */
export function presentMode(record: ModeRecord, t: (key: string, fallback: string) => string): ModeRecord {
  const copy = <T extends { label: string; labelKey?: string; description?: string; descriptionKey?: string }>(
    value: T,
  ) => {
    const { labelKey, descriptionKey, ...plain } = value;
    return {
      ...plain,
      label: labelKey ? t(labelKey, value.label) : value.label,
      ...(descriptionKey && value.description !== undefined
        ? { description: t(descriptionKey, value.description) }
        : {}),
    };
  };
  return {
    ...record,
    descriptor: {
      ...copy(record.descriptor),
      actions: record.descriptor.actions.map((action) => ({
        ...copy(action),
        parameters: action.parameters.map((parameter) =>
          parameter.kind === 'enum' ? { ...copy(parameter), choices: parameter.choices.map(copy) } : copy(parameter),
        ),
      })),
    },
  };
}

/**
 * The catalog as a client should see it: one entry per mode, sorted the way
 * the leader menu sorts, with only the actions this session kind can take and
 * none of the registration bookkeeping a client has no use for.
 */
export function projectModes(
  snapshot: ModeCatalogSnapshot,
  kind: ModeSessionKind,
  t: (key: string, fallback: string) => string = (_key, fallback) => formatMessage(fallback),
): ModeProjection {
  const modes: ModeRecordProjection[] = snapshot.modes
    .map((record) => presentMode(record, t))
    .map((record) => ({
      id: record.descriptor.id,
      label: record.descriptor.label,
      description: record.descriptor.description,
      order: record.descriptor.order,
      activation: record.state.activation,
      condition: record.state.condition,
      ...(record.state.detail ? { detail: record.state.detail } : {}),
      actions: record.descriptor.actions
        .filter((action) => action.contexts.includes(kind))
        .map((action) => {
          const availability = record.state.actions.find((entry) => entry.id === action.id);
          return {
            id: action.id,
            ...(action.transition ? { transition: action.transition } : {}),
            label: action.label,
            description: action.description,
            enabled: availability?.enabled !== false,
            ...(availability?.disabledReason ? { disabledReason: availability.disabledReason } : {}),
            needsInput: action.parameters.some((parameter) => parameter.required),
          };
        }),
    }))
    .sort((left, right) => left.order - right.order || left.label.localeCompare(right.label));
  return { version: 1, revision: snapshot.revision, modes };
}

/** Pure write-time policy. Bump schemaId at the caller if acceptance changes. */
export function acceptsModeSelection(data: unknown): boolean {
  return !!data && typeof data === 'object' && 'modes' in data && Array.isArray(data.modes);
}

/** Reads the latest valid persisted activation set; absence preserves caller defaults. */
export function restoreModeSelection(entries: readonly unknown[]): string[] | undefined {
  for (const entry of [...entries].reverse()) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('customType' in entry) ||
      entry.customType !== PO_MODE_ENTRY_TYPE ||
      !('data' in entry)
    )
      continue;
    const data = entry.data;
    if (!data || typeof data !== 'object' || !('modes' in data) || !Array.isArray(data.modes)) continue;
    return [
      ...new Set(
        data.modes
          .filter(
            (mode) => mode && typeof mode === 'object' && mode.activation === 'active' && typeof mode.id === 'string',
          )
          .map((mode) => mode.id as string),
      ),
    ];
  }
  return undefined;
}
