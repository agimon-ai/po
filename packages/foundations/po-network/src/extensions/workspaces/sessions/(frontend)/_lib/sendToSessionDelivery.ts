import type { WebPluginRuntime } from '@agimon-ai/po-core/web';

/**
 * Delivers one send through the started runtime that owns the sending session.
 *
 * DESIGN PATTERNS:
 * - Host-neutral and stateless: the web and native request files each keep
 *   their own runtime list (from their own po-core entry) and pass it in.
 *   The phone starts one runtime per computer; a send goes through the one
 *   that owns the sending session, with that computer's local ids.
 *
 * AVOID:
 * - Value imports from a po-core entry here. Native plugins may not import
 *   `po-core/web`, and web plugins may not import `po-core/native`.
 */

/** The runtime that owns `from`, with both ids as its computer knows them; undefined when none does. */
function route(runtimes: readonly WebPluginRuntime[], input: { from: string; to: string }) {
  const owners = runtimes.flatMap((runtime) => {
    try {
      const from = runtime.localSessionId?.(input.from) ?? input.from;
      const to = runtime.localSessionId?.(input.to) ?? input.to;
      // An unqualified id belongs to the computer that would leave it unqualified (the local hub).
      const owns = from !== input.from || (runtime.qualifySessionId?.(input.from) ?? input.from) === input.from;
      return owns ? [{ runtime, from, to }] : [];
    } catch {
      // localSessionId refuses an id of another computer: this runtime does not own the send.
      return [];
    }
  });
  return owners.at(-1);
}

/** Steers `text` into session `to`. Resolves to the reason shown when it was refused, or undefined once delivered. */
export async function deliverToSession(
  runtimes: readonly WebPluginRuntime[],
  input: { from: string; to: string; text: string },
): Promise<string | undefined> {
  const owner = route(runtimes, input);
  if (!owner) return 'Po is not connected. Your text is kept; try again.';
  try {
    await owner.runtime.invokeServerMethod({
      mount: { scope: 'host' },
      service: 'sessions',
      method: 'sendToSession',
      input: { from: owner.from, to: owner.to, text: input.text },
    });
    return undefined;
  } catch (error) {
    return error instanceof Error && error.message !== '' ? error.message : 'The message was not delivered.';
  }
}
