import { DEFAULT_ASSISTANT_WAKE_PERIOD_MS, isAssistantWakePeriodMs } from '@agimon-ai/po-core/hubChannel';
import { type ApiTransport, pluginApiUrl, sessionApiAddress, sessionApiPath } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

export const WAKE_MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 1440;
const MINUTES_PER_HOUR = 60;
const HTTP_CONFLICT = 409;

export function parseWakeMinutes(text: string): number | undefined {
  if (!/^\d+$/u.test(text)) return undefined;
  const ms = Number(text) * WAKE_MINUTE_MS;
  return isAssistantWakePeriodMs(ms) ? ms : undefined;
}

export function wakePeriodLabel(ms: number): string {
  const minutes = ms / WAKE_MINUTE_MS;
  if (minutes % MINUTES_PER_DAY === 0)
    return `${minutes / MINUTES_PER_DAY} ${minutes === MINUTES_PER_DAY ? 'day' : 'days'}`;
  if (minutes % MINUTES_PER_HOUR === 0)
    return `${minutes / MINUTES_PER_HOUR} ${minutes === MINUTES_PER_HOUR ? 'hour' : 'hours'}`;
  return `${Number(minutes.toFixed(2))} min`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

async function assistantSettings(request: ApiTransport, sessionId: string, init: RequestInit) {
  // po-assistant-terminology: ignore - /bot is the Tier 5 HTTP route kept for rolling host compatibility.
  const response = await request(`${sessionApiPath(sessionId)}/bot`, init);
  if (!response.ok && response.status !== HTTP_CONFLICT) throw new Error('Assistant settings unavailable.');
  const body = record(await response.json());
  // po-assistant-terminology: ignore - the response body keeps the Tier 5 wire field bot.
  const assistant = record(body?.['bot']);
  const revision = body?.['revision'];
  const overrideMs = assistant?.['wakePeriodMs'];
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (overrideMs !== undefined && !isAssistantWakePeriodMs(overrideMs))
  )
    throw new Error('Invalid assistant settings.');
  return { assistant: assistant !== undefined, revision, overrideMs, conflict: response.status === HTTP_CONFLICT };
}

type WakeSettings = { revision: number; overrideMs?: number; inheritedMs?: number; usesProfile: boolean };

/** Transport comes from the web or native host. Never auto-replay a write with a fresher revision. */
export function useAssistantWake(request: ApiTransport, sessionId: string | undefined, profileKey: string | undefined) {
  const [settings, setSettings] = useState<WakeSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signal = useRef<AbortSignal | undefined>(undefined);
  const saving = useRef(false);
  useEffect(() => {
    setSettings(undefined);
    setError('');
    setBusy(false);
    saving.current = false;
    if (!sessionId) return;
    const controller = new AbortController();
    signal.current = controller.signal;
    const init = { signal: controller.signal, cache: 'no-store' } as const;
    void (async () => {
      const settings = await assistantSettings(request, sessionId, init);
      if (!settings.assistant || controller.signal.aborted) return;
      const inherited = await request(pluginApiUrl(sessionApiAddress(sessionId), 'profile', '/current'), init)
        .then(async (response) => {
          if (response.status === 404) return { inheritedMs: DEFAULT_ASSISTANT_WAKE_PERIOD_MS, usesProfile: false };
          if (!response.ok) return { usesProfile: false };
          const ms = record(await response.json())?.['wakePeriodMs'];
          return {
            inheritedMs: isAssistantWakePeriodMs(ms) ? ms : DEFAULT_ASSISTANT_WAKE_PERIOD_MS,
            usesProfile: isAssistantWakePeriodMs(ms),
          };
        })
        .catch(() => ({ usesProfile: false }));
      if (!controller.signal.aborted) setSettings({ ...settings, ...inherited });
    })().catch(() => {
      if (!controller.signal.aborted) setError('The wake period could not be loaded. Reopen settings to retry.');
    });
    return () => controller.abort();
  }, [request, sessionId, profileKey]);

  const save = async (wakePeriodMs: number | null): Promise<boolean> => {
    const current = signal.current;
    if (!sessionId || !settings || !current || current.aborted || saving.current) return false;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const reply = await assistantSettings(request, sessionId, {
        method: 'PUT',
        signal: current,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakePeriodMs, revision: settings.revision }),
      });
      if (current.aborted) return false;
      if (!reply.assistant) throw new Error('Assistant settings unavailable.');
      setSettings({ ...settings, revision: reply.revision, overrideMs: reply.overrideMs });
      if (reply.conflict) {
        setError('The period changed elsewhere. Review the saved period before trying again.');
        return false;
      }
      return true;
    } catch {
      if (!current.aborted) setError('The period was not saved. Try again.');
      return false;
    } finally {
      if (!current.aborted) {
        saving.current = false;
        setBusy(false);
      }
    }
  };
  const inheritedLabel = settings?.inheritedMs === undefined ? undefined : wakePeriodLabel(settings.inheritedMs);
  const inheritedSource = settings?.usesProfile ? 'Profile' : 'Default';
  return {
    settings,
    busy,
    error,
    save,
    inheritedLabel,
    inheritedSource,
    minutes: Math.ceil(
      (settings?.overrideMs ?? settings?.inheritedMs ?? DEFAULT_ASSISTANT_WAKE_PERIOD_MS) / WAKE_MINUTE_MS,
    ),
    summary:
      settings?.overrideMs === undefined
        ? inheritedLabel
          ? `${inheritedLabel} · ${inheritedSource}`
          : 'Profile period unavailable'
        : `${wakePeriodLabel(settings.overrideMs)} · Session override`,
  };
}
