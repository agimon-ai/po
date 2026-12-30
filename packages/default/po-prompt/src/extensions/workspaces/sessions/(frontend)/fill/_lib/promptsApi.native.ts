import { t } from '@agimon-ai/po-core/native';

import { api } from '../../../../../../../generated/client.native';
import { NAME_PARAM } from '../../../../../../constants/promptsApi';
import type { SavedPromptView } from '../../../../../../types/webPrompts';

/**
 * The phone's copy of promptsApi: the same calls on the native generated
 * client, so the phone bundle never loads the web one. Keep the two in step.
 */

const unreachable = () => t('prompts.ui.theHubDidNotAnswer', 'The hub did not answer.');

interface Failure {
  error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The hub, or one session's own copy of it; a null session id is the hub. */
function scoped(sessionId?: string | null) {
  return sessionId == null ? api.host : api.session(sessionId);
}

/** The message a reader is shown for a refused call: the route's own words, or the status. */
function messageOf(result: { status: number; error: string }): string {
  return result.error === ''
    ? t('prompts.ui.theHubAnswered', 'The hub answered {value1}.', { value1: String(result.status) })
    : result.error;
}

export async function fetchSavedPrompts(
  signal?: AbortSignal,
  sessionId?: string | null,
): Promise<{ prompts: readonly SavedPromptView[] } | Failure> {
  const result = await scoped(sessionId).list(signal ? { signal } : {});
  if (!result.ok) {
    // Status 0 is the transport never answering; an abort is the caller's own doing.
    if (result.status === 0) return { error: signal?.aborted === true ? '' : unreachable() };
    return { error: messageOf(result) };
  }
  if (!isRecord(result.data))
    return { error: t('prompts.ui.theHubSentAMalformedPromptList', 'The hub sent a malformed prompt list.') };
  const prompts = result.data.prompts;
  return { prompts: Array.isArray(prompts) ? (prompts as readonly SavedPromptView[]) : [] };
}

export async function saveSavedPrompt(
  name: string,
  text: string,
  sessionId?: string | null,
): Promise<Failure | undefined> {
  const result = await scoped(sessionId).save({ params: { [NAME_PARAM]: name }, body: { text } });
  return result.ok ? undefined : { error: result.status === 0 ? unreachable() : messageOf(result) };
}

export async function deleteSavedPrompt(name: string, sessionId?: string | null): Promise<Failure | undefined> {
  const result = await scoped(sessionId).remove({ params: { [NAME_PARAM]: name } });
  return result.ok ? undefined : { error: result.status === 0 ? unreachable() : messageOf(result) };
}
