import { formatMessage } from '@agimon-ai/po-core/locale';

import type { DesktopNotification } from '../../types/notifications';

const ELLIPSIS = '…';
const MAX_BODY_LENGTH = 240;
const MAX_PROMPT_TITLE_LENGTH = 36;
const SHELL_TITLE_SEPARATOR = ' - ';
const SHELL_TITLE_PREFIX = 'π';

function repositoryName(cwd: string): string {
  const path = cwd.replace(/^[a-z]:/i, '').replaceAll('\\', '/');
  let end = path.length;
  while (end && path[end - 1] === '/') end--;
  return path.slice(path.lastIndexOf('/', end - 1) + 1, end);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}${ELLIPSIS}` : value;
}

/** The first user prompt, shortened to fit a shell tab. A blank prompt names nothing. */
export function promptTitle(prompt: string): string | undefined {
  const normalized = collapseWhitespace(prompt);
  return normalized ? truncate(normalized, MAX_PROMPT_TITLE_LENGTH) : undefined;
}

export interface ShellTabTitleInput {
  cwd: string;
  sessionName?: string;
  prompt?: string;
}

/**
 * The idle shell-tab title: `π - <label> - <repository>`.
 *
 * The session name wins over the first prompt because the user chose it. With
 * neither, the repository alone still tells two tabs apart.
 */
export function shellTabTitle({ cwd, sessionName, prompt }: ShellTabTitleInput): string {
  const repository = repositoryName(cwd);
  const label = sessionName ?? prompt;
  return label
    ? `${SHELL_TITLE_PREFIX}${SHELL_TITLE_SEPARATOR}${label}${SHELL_TITLE_SEPARATOR}${repository}`
    : `${SHELL_TITLE_PREFIX}${SHELL_TITLE_SEPARATOR}${repository}`;
}

/** Notification bodies are one line in a system panel, so they collapse and truncate. */
export function notificationBody(body: string): string {
  return truncate(collapseWhitespace(body), MAX_BODY_LENGTH);
}

/** Renders one message: a language pack's text for `key`, or the English `fallback`. */
export type NotificationTranslate = (
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;

const english: NotificationTranslate = (_key, fallback, vars) => formatMessage(fallback, vars);

/** Sent while the agent holds the turn and something is blocking on the user. */
export function attentionNotification(body: string, t: NotificationTranslate = english): DesktopNotification {
  return {
    title: t('notification.attention.title', 'Po needs your input'),
    subtitle: t('notification.attention.subtitle', 'Approval or feedback required'),
    body,
  };
}

/**
 * Builds privacy-safe generic external lock-screen and browser OS alert copy strictly from allowlisted
 * localized strings. Never embeds private request titles, file paths, or prompts.
 */
export function externalAlertNotification(
  category: 'approvals' | 'input',
  t: NotificationTranslate = english,
  source?: string,
): DesktopNotification {
  if (category === 'approvals') {
    const cleanSource = source?.trim();
    return {
      title: t('approval.notice.title', 'Approval needed'),
      subtitle: '',
      body: cleanSource
        ? t('approval.notice.body', '{source} request', { source: cleanSource })
        : t('approval.notice.genericBody', 'Action waiting for your approval'),
    };
  }
  return {
    title: t('notification.input.title', 'Input needed'),
    subtitle: '',
    body: t('notification.question.waiting', 'A question is waiting for your answer.'),
  };
}

/**
 * Sent once a run has stopped. The title carries the session name so it shows even where a
 * platform hides subtitles; an unnamed session (the hub sends `''`) falls back to the repository.
 */
export function settledNotification(
  { cwd, sessionName }: { cwd: string; sessionName?: string },
  t: NotificationTranslate = english,
): DesktopNotification {
  const repository = repositoryName(cwd);
  const name = sessionName?.trim();
  return {
    title: t('notification.settled.title', 'Po finished: {name}', { name: name || repository }),
    subtitle: name ? repository : '',
    body: t('notification.settled.body', 'The agent finished its work and is waiting for you.'),
  };
}
