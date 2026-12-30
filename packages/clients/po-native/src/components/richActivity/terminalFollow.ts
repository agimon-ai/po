import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

export type TerminalRequest = Parameters<NonNullable<WebPluginSlotProps['renderRunnerTerminal']>>[0];
export const MAX_TERMINAL_BYTES = 64 * 1024;
export const MAX_INPUT_CHARACTERS = 4096;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Input messages cannot request routes, navigation, files or credentials. */
export function terminalInput(message: string, session: string): string | undefined {
  if (message.length > MAX_INPUT_CHARACTERS * 6 + 256) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== 3 ||
    input.type !== 'input' ||
    input.session !== session ||
    typeof input.text !== 'string' ||
    input.text.length === 0 ||
    input.text.length > MAX_INPUT_CHARACTERS
  )
    return undefined;
  return input.text;
}

/** Acknowledgement is bounded and can only settle the one outstanding trusted xterm write. */
export function terminalWriteAck(message: string, session: string, id: number): boolean {
  if (message.length > 512) return false;
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    return false;
  }
  if (typeof value !== 'object' || value === null) return false;
  const ack = value as Record<string, unknown>;
  return (
    Object.keys(ack).length === 3 &&
    ack.type === 'written' &&
    ack.session === session &&
    ack.id === id &&
    Number.isSafeInteger(ack.id)
  );
}

/** Serial finite reads. Raw bytes go to xterm, whose decoder preserves split UTF-8 and ANSI. */
export function followTerminal(
  request: TerminalRequest,
  sink: { reset(): void; write(base64: string): Promise<void> },
  report: (error: Error) => void,
  interval = 250,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let offset = 0;
  let generation: string | undefined;
  const poll = async (): Promise<void> => {
    try {
      const result = await request.read(offset, generation, controller.signal);
      if (controller.signal.aborted) return;
      if (
        typeof result.chunk !== 'string' ||
        result.chunk.length > Math.ceil(MAX_TERMINAL_BYTES / 3) * 4 ||
        !BASE64.test(result.chunk) ||
        !Number.isSafeInteger(result.offset) ||
        result.offset < 0 ||
        typeof result.reset !== 'boolean' ||
        typeof result.exists !== 'boolean' ||
        typeof result.hasMore !== 'boolean' ||
        typeof result.ended !== 'boolean' ||
        (result.incomplete !== undefined && typeof result.incomplete !== 'boolean') ||
        (result.generation !== undefined && (typeof result.generation !== 'string' || result.generation.length > 256))
      )
        throw new Error('Invalid finite terminal reply.');
      const bytes =
        (result.chunk.length / 4) * 3 - (result.chunk.endsWith('==') ? 2 : result.chunk.endsWith('=') ? 1 : 0);
      const reset = result.reset || generation !== result.generation;
      if (
        bytes > MAX_TERMINAL_BYTES ||
        (!reset && result.offset !== offset + bytes) ||
        (reset && result.offset < bytes) ||
        (result.hasMore && bytes === 0)
      )
        throw new Error('Invalid terminal cursor.');
      if (reset) sink.reset();
      if (result.chunk !== '') await sink.write(result.chunk);
      if (controller.signal.aborted) return;
      offset = result.offset;
      generation = result.generation;
      if (result.ended && !result.hasMore) {
        if (result.incomplete) report(new Error('Final terminal output could not be confirmed.'));
        return;
      }
      timer = setTimeout(
        () => {
          void poll();
        },
        result.hasMore ? 0 : interval,
      );
    } catch (error) {
      if (!controller.signal.aborted) report(error instanceof Error ? error : new Error('Terminal follow failed.'));
    }
  };
  void poll();
  return () => {
    controller.abort();
    if (timer !== undefined) clearTimeout(timer);
  };
}
