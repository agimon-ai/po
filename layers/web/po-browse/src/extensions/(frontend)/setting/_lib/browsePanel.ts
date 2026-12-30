import type { t as translate } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';

import { browseSettingsSection } from '../../_lib/browseSettings';

export type BrowseFieldId = 'engine' | 'fallback';
export interface BrowseConfig {
  values: Partial<Record<BrowseFieldId, string>>;
  hash: string;
}
export type BrowseConfigResult = { ok: true; config: BrowseConfig } | { ok: false; error: string; conflict?: boolean };

// The host settings routes are shared with the web editor; plugins cannot import the dashboard.
const CONFIG_ROUTE = '/api/settings';
const VALUE_ROUTE = '/api/settings/value';
const unreachable = (t: typeof translate) =>
  t('browse.ui.theRequestDidNotReachPoOnYourComputer', 'The request did not reach Po on your computer.');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function configOf(t: typeof translate, response: Response): Promise<BrowseConfigResult> {
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    return {
      ok: false,
      error:
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('browse.request.status', 'Po answered {status}.', { status: response.status }),
    };
  }
  if (!isRecord(body) || !isRecord(body.values) || !isRecord(body.hashes) || typeof body.hashes.host !== 'string') {
    return { ok: false, error: t('browse.ui.poAnsweredWithNoConfiguration', 'Po answered with no configuration.') };
  }
  const values: BrowseConfig['values'] = {};
  for (const field of browseSettingsSection(t).fields) {
    const entry = body.values[field.keyPath.join('.')];
    if (isRecord(entry) && typeof entry.value === 'string' && entry.origin !== 'default') {
      values[field.id as BrowseFieldId] = entry.value;
    }
  }
  return { ok: true, config: { values, hash: body.hashes.host } };
}

export async function readBrowseConfig(
  t: typeof translate,
  request: SettingsPanelProps['request'],
): Promise<BrowseConfigResult> {
  const search = new URLSearchParams({ repoRoot: '' });
  for (const field of browseSettingsSection(t).fields) search.append('key', field.keyPath.join('.'));
  try {
    return await configOf(t, await request(`${CONFIG_ROUTE}?${search.toString()}`));
  } catch {
    return { ok: false, error: unreachable(t) };
  }
}

/**
 * Writes one host choice; null clears it to the default. Only a confirmed write and re-read succeeds.
 * A transport failure leaves the outcome unknown, so it re-reads first and retries once only when the
 * write did not land; a 409 or an HTTP rejection is an answer and is never retried.
 */
export async function writeBrowseValue(
  t: typeof translate,
  requestWithStepUp: SettingsPanelProps['requestWithStepUp'],
  id: BrowseFieldId,
  value: string | null,
  hash: string,
  retry = true,
): Promise<BrowseConfigResult> {
  const field = browseSettingsSection(t).fields.find((candidate) => candidate.id === id);
  if (!field || (value !== null && !field.options?.some((option) => option.value === value))) {
    return {
      ok: false,
      error: t('browse.ui.chooseOneOfTheBrowserSettingsOffered', 'Choose one of the browser settings offered.'),
    };
  }
  try {
    const response = await requestWithStepUp(VALUE_ROUTE, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoRoot: '', scope: 'host', keyPath: field.keyPath, value, expectedHash: hash }),
    });
    if (response.status === 409)
      return {
        ok: false,
        conflict: true,
        error: t(
          'browse.ui.theSettingsChangedOnYourComputerTryAgain',
          'The settings changed on your computer. Try again.',
        ),
      };
    if (!response.ok) return await configOf(t, response);
    return await readBrowseConfig(t, requestWithStepUp);
  } catch {
    if (!retry) return { ok: false, error: unreachable(t) };
    const fresh = await readBrowseConfig(t, requestWithStepUp);
    if (!fresh.ok) return { ok: false, error: unreachable(t) };
    if (fresh.config.values[id] === (value ?? undefined)) return fresh;
    return writeBrowseValue(t, requestWithStepUp, id, value, fresh.config.hash, false);
  }
}
