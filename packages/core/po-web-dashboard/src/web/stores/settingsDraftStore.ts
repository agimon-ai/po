import type { SettingsFieldContribution, SettingsSectionContribution } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import type { SettingsConfigView, SettingsFileScope } from '../../types/settings';
import { readSettingsConfig, writeSettingsValue } from '../lib/settingsApi';
import {
  canSaveSettings,
  modelChoiceDrafts,
  plannedSettingsWrites,
  settingsFieldDirty,
  settingsFieldKeys,
  settingsKeyOf,
} from '../lib/settingsDraft';
import { sessionsStore } from './sessionsStore';
import { refreshSessionFacts } from './sessionStore';

export interface SettingsDraftTarget {
  section: SettingsSectionContribution;
  scope: SettingsFileScope;
  repoRoot: string;
  workspaceId?: string;
  /** A paired computer; unset is this shell's own host. */
  hostId?: string;
}
export interface SettingsDraftState {
  config?: SettingsConfigView;
  drafts: Record<string, string | null>;
  busy: boolean;
  error: string;
  note: string;
}
export const EMPTY_SETTINGS_DRAFT: SettingsDraftState = { drafts: {}, busy: false, error: '', note: '' };
export const settingsDraftStore = new Store<Record<string, SettingsDraftState>>({});
const loading = new Map<string, Promise<void>>();

export function settingsDraftKey(target: SettingsDraftTarget): string {
  return JSON.stringify([
    target.scope,
    target.repoRoot,
    target.workspaceId ?? '',
    target.section.id,
    target.hostId ?? '',
  ]);
}

function patch(key: string, update: Partial<SettingsDraftState>): void {
  settingsDraftStore.setState((state) => ({ ...state, [key]: { ...(state[key] ?? EMPTY_SETTINGS_DRAFT), ...update } }));
}

export function loadSettingsDraft(target: SettingsDraftTarget): Promise<void> {
  const key = settingsDraftKey(target);
  const pending = loading.get(key);
  if (pending) return pending;
  if (settingsDraftStore.state[key]?.busy) return Promise.resolve();
  const request: Promise<void> = Promise.resolve().then(async () => {
    try {
      const result = await readSettingsConfig(
        target.repoRoot,
        target.section.fields.flatMap(settingsFieldKeys),
        target.workspaceId,
        target.hostId,
      );
      if (loading.get(key) !== request || settingsDraftStore.state[key]?.busy) return;
      patch(key, result.ok ? { config: result.config, error: '' } : { error: result.error });
    } catch (error) {
      if (loading.get(key) === request) patch(key, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (loading.get(key) === request) loading.delete(key);
    }
  });
  loading.set(key, request);
  return request;
}

export function setSettingsDraft(
  target: SettingsDraftTarget,
  field: SettingsFieldContribution,
  value: string | null | undefined,
): void {
  const key = settingsDraftKey(target);
  const current = settingsDraftStore.state[key]?.drafts ?? {};
  // A model field's thinking key moves with it: revert drops both, reset clears both.
  if (field.kind === 'model' && (value === undefined || value === null)) {
    patch(key, { drafts: modelChoiceDrafts(field, current, value), note: '' });
    return;
  }
  const drafts = { ...current };
  if (value === undefined) delete drafts[settingsKeyOf(field)];
  else drafts[settingsKeyOf(field)] = value;
  patch(key, { drafts, note: '' });
}

/** One Model choice edit: the model key and its thinking key, landing together in the next save. */
export function setSettingsModelDraft(
  target: SettingsDraftTarget,
  field: SettingsFieldContribution,
  choice: { model: string | null; thinking: string | null } | null | undefined,
): void {
  const key = settingsDraftKey(target);
  patch(key, { drafts: modelChoiceDrafts(field, settingsDraftStore.state[key]?.drafts ?? {}, choice), note: '' });
}

export function discardSettingsDraft(target: SettingsDraftTarget): void {
  const key = settingsDraftKey(target);
  if (!settingsDraftStore.state[key]?.busy) patch(key, { drafts: {}, error: '', note: '' });
}

/** Admission and acknowledgement outlive the view that started a save. Never clear a newer edit. */
export async function saveSettingsDraft(target: SettingsDraftTarget): Promise<boolean> {
  const key = settingsDraftKey(target);
  const state = settingsDraftStore.state[key];
  const dirty = target.section.fields.filter((field) => settingsFieldDirty(field, state?.drafts ?? {})).length;
  if (!state?.config || state.busy || !canSaveSettings({ dirty, scope: target.scope, repoRoot: target.repoRoot }))
    return false;
  const { config, drafts } = state;
  patch(key, { busy: true, error: '', note: '' });
  loading.delete(key);
  try {
    const planned = plannedSettingsWrites({
      fields: target.section.fields,
      drafts,
      scope: target.scope,
      repoRoot: target.repoRoot,
      startingHash: config.hashes[target.scope],
    });
    const result = await writeSettingsValue(
      {
        repoRoot: target.repoRoot,
        scope: target.scope,
        expectedHash: config.hashes[target.scope],
        edits: planned.map(({ keyPath, value }) => ({ keyPath, value })),
      },
      target.workspaceId,
      target.hostId,
    );
    if (!result.ok) {
      patch(key, { error: result.error });
      return false;
    }
    const remaining = { ...settingsDraftStore.state[key]?.drafts };
    for (const fieldKey of target.section.fields.flatMap(settingsFieldKeys)) {
      if (fieldKey in drafts && remaining[fieldKey] === drafts[fieldKey]) delete remaining[fieldKey];
    }
    patch(key, {
      config: { ...result.config, values: { ...config.values, ...result.config.values } },
      drafts: remaining,
      note: `Saved ${String(dirty)} ${dirty === 1 ? 'setting' : 'settings'}.`,
    });
    for (const sessionId of Object.keys(sessionsStore.state.byId)) refreshSessionFacts(sessionId);
    return true;
  } catch (error) {
    patch(key, { error: error instanceof Error ? error.message : String(error) });
    return false;
  } finally {
    patch(key, { busy: false });
  }
}
