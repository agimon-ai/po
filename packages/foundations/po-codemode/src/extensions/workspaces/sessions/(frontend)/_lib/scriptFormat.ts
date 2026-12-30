import type { BackgroundScriptOutcome, BackgroundScriptView } from '../../../../../types/backgroundScripts';
import { execSummary } from '../tool/_lib/execToolView';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

const english: Translate = (_key, fallback, vars) =>
  fallback.replace(/\{(\w+)\}/gu, (slot, name: string) => (vars?.[name] === undefined ? slot : String(vars[name])));

/** Human-readable single-line name for a background script. */
export function scriptDisplayName(label: string, t?: Translate): string {
  const say = t ?? english;
  if (label.trim() === '') return say('codemode.ui.backgroundScriptLabel', 'Background script');
  return execSummary({ code: label }, say);
}

/** Subtitle describing recorded call activity for a background script row. */
export function scriptActivitySubtitle(
  script: Pick<BackgroundScriptView, 'callsCount' | 'lastCall'>,
  t?: Translate,
): string {
  const say = t ?? english;
  if (script.callsCount === undefined) {
    return say('codemode.ui.backgroundScriptLabel', 'Background script');
  }
  const countText =
    script.callsCount === 1
      ? say('codemode.ui.callCountOne', '{count} call', { count: 1 })
      : say('codemode.ui.callCount', '{count} calls', { count: script.callsCount });
  if (script.callsCount === 0 && script.lastCall === undefined) {
    return say('codemode.ui.backgroundScriptLabel', 'Background script');
  }
  return script.lastCall ? `${countText} · ${script.lastCall}` : countText;
}

export interface ScriptOutcomePresentation {
  readonly label: string;
  readonly webBadgeTone: 'green' | 'neutral' | 'red' | 'magenta' | 'blue';
  readonly nativeBadgeTone: 'ok' | 'neutral' | 'error' | 'accent' | 'running';
  readonly dotTone: 'green' | 'red' | 'yellow' | 'muted';
}

/** Maps a terminal script outcome to its shared label and semantic tones. */
export function scriptOutcomePresentation(outcome: BackgroundScriptOutcome, t?: Translate): ScriptOutcomePresentation {
  const say = t ?? english;
  switch (outcome) {
    case 'completed':
      return {
        label: say('codemode.ui.completedLabel', 'Completed'),
        webBadgeTone: 'green',
        nativeBadgeTone: 'ok',
        dotTone: 'green',
      };
    case 'stopped':
      return {
        label: say('codemode.ui.stoppedLabel', 'Stopped'),
        webBadgeTone: 'neutral',
        nativeBadgeTone: 'neutral',
        dotTone: 'muted',
      };
    case 'timed-out':
      return {
        label: say('codemode.ui.timedOutLabel', 'Timed out'),
        webBadgeTone: 'red',
        nativeBadgeTone: 'error',
        dotTone: 'red',
      };
    case 'approval-pending':
      return {
        label: say('codemode.ui.sentForApprovalLabel', 'Sent for approval'),
        webBadgeTone: 'magenta',
        nativeBadgeTone: 'accent',
        dotTone: 'yellow',
      };
    case 'review-failed':
      return {
        label: say('codemode.ui.reviewFailedLabel', 'Review failed'),
        webBadgeTone: 'red',
        nativeBadgeTone: 'error',
        dotTone: 'red',
      };
    case 'blocked':
      return {
        label: say('codemode.ui.callBlockedLabel', 'Call blocked'),
        webBadgeTone: 'blue',
        nativeBadgeTone: 'neutral',
        dotTone: 'muted',
      };
    case 'failed':
      return {
        label: say('codemode.ui.failedLabel', 'Failed'),
        webBadgeTone: 'red',
        nativeBadgeTone: 'error',
        dotTone: 'red',
      };
  }
}

/** Formats how long ago an ISO timestamp occurred for recent-script subtitles. */
export function formatRelativeAge(iso: string, now = Date.now(), t?: Translate): string {
  const say = t ?? english;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const elapsedSec = Math.max(0, Math.floor((now - parsed) / 1000));
  if (elapsedSec < 60) return say('codemode.ui.justNow', 'just now');
  const mins = Math.floor(elapsedSec / 60);
  if (mins < 60) return say('codemode.ui.minutesAgo', '{count}m ago', { count: mins });
  const hours = Math.floor(mins / 60);
  return say('codemode.ui.hoursAgo', '{count}h ago', { count: hours });
}
