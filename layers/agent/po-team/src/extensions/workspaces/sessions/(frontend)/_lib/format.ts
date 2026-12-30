import type { t as translate } from '@agimon-ai/po-core/web';

/**
 * Local copies of the host cockpit's pure formatters
 * (po-web src/web/lib/sessionSummary.ts): this plugin ships zero host
 * imports so the cockpit's bundler can compile it from any install.
 */
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export function formatRunDuration(
  elapsedMs: number,
  t: typeof translate = (_key, fallback, vars) =>
    fallback.replace(/\{(\w+)\}/gu, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  if (elapsedMs < MINUTE_MS) return t('team.duration.underMinute', '<1m');
  if (elapsedMs < HOUR_MS) return t('team.duration.minutes', '{count}m', { count: Math.floor(elapsedMs / MINUTE_MS) });
  const hours = Math.floor(elapsedMs / HOUR_MS);
  const minutes = Math.floor((elapsedMs % HOUR_MS) / MINUTE_MS);
  return t('team.duration.hoursMinutes', '{hours}h {minutes}m', { hours, minutes: String(minutes).padStart(2, '0') });
}

export function formatTokens(count: number, locale = 'en'): string {
  try {
    return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(count);
  } catch {
    return String(count);
  }
}

export function abbreviateCwd(cwd: string): string {
  const match = /^\/(?:Users|home)\/[^/]+/u.exec(cwd);
  if (!match) return cwd;
  return `~${cwd.slice(match[0].length)}`;
}

/** What to call a run on screen: the identity's first name, else the agent name. Never a run id. */
export function agentRunLabel(run: { agent: string; identity?: string }): string {
  return agentDisplay(run).name;
}

export interface AgentDisplay {
  /** What a person calls it: the identity's first name, else the agent name. */
  name: string;
  /** The agent definition beneath a named run, empty when the name already is it. */
  role: string;
  /** Stable per agent, so its avatar keeps one colour wherever it appears. */
  seed: string;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** `faris-c-6` reads "Faris"; a run without an identity reads as its agent name. */
export function agentDisplay(run: { agent: string; identity?: string }): AgentDisplay {
  const first = run.identity?.split('-')[0];
  if (!run.identity || !first) return { name: run.agent, role: '', seed: run.agent };
  return { name: capitalize(first), role: run.agent, seed: run.identity };
}

export function agentTabLabel(run: { agent: string; identity?: string }, fallback: string) {
  const { name, role } = agentDisplay(run);
  return role ? `${name} · ${role}` : fallback;
}

/** One run state, in the host's shared outcome vocabulary. */
export const RUN_BADGE = (t: (key: string, fallback: string) => string) =>
  ({
    queued: { label: t('team.ui.queuedUpper', 'QUEUED'), tone: 'neutral' },
    running: { label: t('team.ui.runningUpper', 'RUNNING'), tone: 'running' },
    done: { label: t('team.ui.doneUpper', 'DONE'), tone: 'ok' },
    failed: { label: t('team.ui.failedUpper', 'FAILED'), tone: 'error' },
    stopped: { label: t('team.ui.stoppedUpper', 'STOPPED'), tone: 'neutral' },
  }) as const;
