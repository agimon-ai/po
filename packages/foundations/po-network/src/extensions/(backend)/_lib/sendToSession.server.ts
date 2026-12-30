import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { Static } from 'typebox';

import type { sendToSessionMethod } from '../../../schemas/sendToSession';

type SendInput = Static<typeof sendToSessionMethod.input>;
type SendResult = Static<typeof sendToSessionMethod.output>;

/**
 * Steers the person's text into another live session, attributed to them. Each refusal reads as the
 * reason the dialog shows, because the text stays there for another try.
 */
export async function sendToSession(service: PoHubSessionService | undefined, input: SendInput): Promise<SendResult> {
  // Internal calls must respect the same closed, plain-text input as the plugin wire.
  if (Object.keys(input).some((key) => !['from', 'to', 'text'].includes(key)))
    throw new Error('Only a plain message can be sent to another session.');
  const text = input.text.trim();
  if (text === '') throw new Error('Write something to send.');
  if (input.to === input.from) throw new Error('That is this session. Pick another one.');
  if (!service?.steer || !service.scopes) throw new Error('This host cannot deliver to another session.');
  const scopes = service.scopes();
  const target = scopes.find((scope) => scope.sessionId === input.to);
  if (target === undefined) throw new Error('That session is not running. Open it to wake it, then send again.');
  const name = target.name?.trim() || input.to;
  const via = scopes.find((scope) => scope.sessionId === input.from)?.name?.trim() || 'another session';
  try {
    await service.steer(input.to, { text, sender: { kind: 'human', name: `From you, via ${via}` } });
  } catch (error) {
    throw new Error(`${name} could not take the message: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return { to: input.to, name };
}
