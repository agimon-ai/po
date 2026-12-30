import { isPoSessionSetupError } from '@agimon-ai/po-core/headless';

/**
 * Answers a session that cannot start until its setup is fixed, as the Node server does. Anything else still throws.
 * A socket upgrade gets the same refusal: the browser sees a failed dial and asks for the reason over HTTP.
 */
export function sessionSetupRefusal(error: unknown): Response {
  if (!isPoSessionSetupError(error))
    throw error instanceof Error ? error : new Error('Session request failed.', { cause: error });
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return Response.json({ error: error.message, ...(code === undefined ? {} : { code }) }, { status: 422 });
}
