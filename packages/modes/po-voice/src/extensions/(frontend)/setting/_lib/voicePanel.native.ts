import type { SettingsPanelProps } from '@agimon-ai/po-core/native';

import { LIVE_DEFAULT_VOICE } from '../../../../constants/voice';
import { voiceSettingsSection } from '../../_lib/voiceSettings';

/*
 * The native Voice page's half of the settings routes. The keys and choices are the web
 * section's, so the two pages cannot drift; the page writes host keys only, as a phone
 * has no repository in view.
 */

// ponytail: the host's settings routes, copied because po-voice cannot import po-web-dashboard; move to a shared contract if a second panel writes.
const CONFIG_ROUTE = '/api/settings';
const VALUE_ROUTE = '/api/settings/value';
const UNREACHABLE = 'The request did not reach Po on your computer.';

/** The rows the phone shows; files, models and timeouts stay on the computer. */
export const VOICE_PANEL_FIELDS = [
  'mode',
  'live-voice',
  'engine',
  'language',
  'endpoint',
  'narration-voice',
  'narration-rate',
] as const;
export type VoiceFieldId = (typeof VOICE_PANEL_FIELDS)[number];

export const DEFAULT_UTTERANCE_IDLE_MS = 3_000;
export const DEFAULT_NARRATION_RATE_WPM = 180;

function fieldOf(id: VoiceFieldId) {
  const field = voiceSettingsSection.fields.find((candidate) => candidate.id === id);
  if (!field) throw new Error(`The voice settings section has no ${id} field.`);
  return field;
}

/** The choices a picker row offers, in the web section's order. */
export function voiceFieldOptions(id: 'live-voice' | 'engine'): readonly string[] {
  return (fieldOf(id).options ?? []).map((option) => option.value);
}

export function voiceFieldIsNumber(id: VoiceFieldId): boolean {
  return fieldOf(id).kind === 'number';
}

/** The values the person set; a key nothing set is absent. */
export interface VoiceConfig {
  values: Partial<Record<VoiceFieldId, string>>;
  /** The host file's hash when read, so a write can prove which bytes it saw. */
  hash: string;
}

export type VoiceConfigResult = { ok: true; config: VoiceConfig } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function configOf(response: Response): Promise<VoiceConfigResult> {
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = isRecord(body) && typeof body.error === 'string' && body.error !== '' ? body.error : undefined;
    return { ok: false, error: error ?? `Po answered ${String(response.status)}.` };
  }
  if (!isRecord(body) || !isRecord(body.values) || !isRecord(body.hashes)) {
    return { ok: false, error: 'Po answered with no configuration.' };
  }
  const values: Partial<Record<VoiceFieldId, string>> = {};
  for (const id of VOICE_PANEL_FIELDS) {
    const entry = body.values[fieldOf(id).keyPath.join('.')];
    if (isRecord(entry) && typeof entry.value === 'string' && entry.origin !== 'default') values[id] = entry.value;
  }
  return { ok: true, config: { values, hash: typeof body.hashes.host === 'string' ? body.hashes.host : '' } };
}

export async function readVoiceConfig(request: SettingsPanelProps['request']): Promise<VoiceConfigResult> {
  const search = new URLSearchParams({ repoRoot: '' });
  for (const id of VOICE_PANEL_FIELDS) search.append('key', fieldOf(id).keyPath.join('.'));
  try {
    return await configOf(await request(`${CONFIG_ROUTE}?${search.toString()}`));
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

/** Saves one host key; `null` clears it back to the default. Answers the config as it now stands. */
export async function writeVoiceValue(
  requestWithStepUp: SettingsPanelProps['requestWithStepUp'],
  id: VoiceFieldId,
  value: string | null,
  hash: string,
): Promise<VoiceConfigResult> {
  const number = value !== null && voiceFieldIsNumber(id) ? Number(value) : undefined;
  try {
    const response = await requestWithStepUp(VALUE_ROUTE, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repoRoot: '',
        scope: 'host',
        keyPath: fieldOf(id).keyPath,
        value: number ?? value,
        expectedHash: hash,
      }),
    });
    if (response.status === 409) return { ok: false, error: 'The settings changed on your computer. Try again.' };
    if (!response.ok) return configOf(response);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
  // The write answers only the key it wrote; read the page's keys back so every row is current.
  return readVoiceConfig(requestWithStepUp);
}

/** Why a typed value cannot be saved, or nothing. */
export function voiceValueProblem(id: VoiceFieldId, value: string, t: Translate = english): string | undefined {
  if (value.trim() === '') return t('voice.settings.valueRequired', 'Type a value, or use the default.');
  if (!voiceFieldIsNumber(id)) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0
    ? undefined
    : t('voice.settings.positiveInteger', 'Use a whole number above 0.');
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The quiet line each row shows: the effective value, in words. */
export function voiceValueLabels(values: VoiceConfig['values'], t: Translate = english) {
  const engine = values.engine ?? 'auto';
  const language = values.language ?? 'auto';
  const seconds = Number(values.endpoint ?? DEFAULT_UTTERANCE_IDLE_MS) / 1000;
  const rate = Number(values['narration-rate'] ?? DEFAULT_NARRATION_RATE_WPM);
  return {
    liveVoice: sentence(values['live-voice'] ?? LIVE_DEFAULT_VOICE),
    engine: engine === 'auto' ? t('voice.settings.auto', 'Auto, uses the first one it finds') : engine,
    language: language === 'auto' ? t('voice.settings.detect', 'Detect automatically') : language,
    endpoint:
      seconds === 1
        ? t('voice.settings.second', '{count} second', { count: seconds })
        : t('voice.settings.seconds', '{count} seconds', { count: seconds }),
    narrationVoice: values['narration-voice'] ?? t('voice.settings.systemDefault', 'System default'),
    narrationRate:
      rate === DEFAULT_NARRATION_RATE_WPM
        ? t('voice.settings.normal', 'Normal')
        : t('voice.settings.wordsPerMinute', '{count} words a minute', { count: rate }),
  };
}
export type VoiceValueLabels = ReturnType<typeof voiceValueLabels>;

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
const english: Translate = (_key, fallback, vars) =>
  fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match));
