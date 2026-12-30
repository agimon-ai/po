import { t } from '@agimon-ai/po-core/web';

type Frame = Record<string, unknown>;

export interface RpcImage {
  type: 'image';
  data: string;
  mimeType: string;
}

let clientRequestSequence = 0;

/** One id per user action; a retry of the same action reuses it so the host can admit it once. */
export function newClientRequestId(): string {
  clientRequestSequence += 1;
  const random = globalThis.crypto?.randomUUID?.() ?? `${String(Date.now())}-${String(clientRequestSequence)}`;
  return `client:${random}`;
}

export function promptCommand(message: string, images: RpcImage[] = [], clientRequestId?: string): Frame {
  return {
    type: 'prompt',
    message,
    ...(images.length > 0 ? { images } : {}),
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
  };
}

export function steerCommand(
  message: string,
  images: RpcImage[] = [],
  clientRequestId?: string,
  targetOperationId?: string,
): Frame {
  return {
    type: 'steer',
    message,
    ...(targetOperationId === undefined ? {} : { targetOperationId }),
    ...(images.length > 0 ? { images } : {}),
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
  };
}

export function followUpCommand(message: string, images: RpcImage[] = [], clientRequestId?: string): Frame {
  return {
    type: 'follow_up',
    message,
    ...(images.length > 0 ? { images } : {}),
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
  };
}

export function enqueueAutomaticCommand(message: string, images: RpcImage[] = []): Frame {
  return { type: 'enqueue_automatic', message, ...(images.length > 0 ? { images } : {}) };
}

export function removeQueuedCommand(id: string): Frame {
  return { type: 'remove_queued', id };
}

export function promoteQueuedCommand(id: string, operationId?: string): Frame {
  return { type: 'promote_queued', id, ...(operationId === undefined ? {} : { operationId }) };
}

export function resumeQueueCommand(): Frame {
  return { type: 'resume_queue' };
}

/** Requests in-place Pi session-tree navigation after the hub resolves the visible transcript id. */
export function rewindCommand(itemId: string): Frame {
  return { type: 'rewind', itemId };
}

export function abortCommand(operationId?: string): Frame {
  return operationId === undefined ? { type: 'abort' } : { type: 'abort', operationId };
}

/** Dismisses a failed settings switch. Tunneled as a cancelled dialog answer so po.session@1 stays unchanged. */
export function dismissSettingsSwitchCommand(id: string): Frame {
  return { type: 'dismiss_settings_switch', id };
}

/** Stops the run and everything detached from it. Tunneled as a reserved abort operation id. */
export function stopAllCommand(): Frame {
  return { type: 'stop_all' };
}

export function clearQueueCommand(): Frame {
  return { type: 'clear_queue' };
}

export function getStateCommand(): Frame {
  return { type: 'get_state' };
}

export function getSessionStatsCommand(): Frame {
  return { type: 'get_session_stats' };
}

export function getCommandsCommand(): Frame {
  return { type: 'get_commands' };
}

let compactCommandSequence = 0;

function nextCompactCommandId(): string {
  compactCommandSequence += 1;
  return `compact-${String(Date.now())}-${String(compactCommandSequence)}`;
}

export function compactCommand(customInstructions?: string, commandId: string = nextCompactCommandId()): Frame {
  return {
    type: 'compact',
    waitFor: 'accepted',
    commandId,
    ...(customInstructions === undefined ? {} : { customInstructions }),
  };
}

/** Drops the model's context without a summary. The transcript stays, with a notice where the memory restarts. */
export function clearCommand(): Frame {
  return { type: 'compact', clear: true };
}

const COMPACT = 'compact';
const CLEAR = 'clear';

/**
 * Pi's built-in slash commands that the cockpit can actually run.
 *
 * `get_commands` reports extension commands, prompt templates and skills, and
 * nothing else, so the built-ins never reach the palette on their own. Nor can
 * they be sent as prompts: `session.prompt` has no branch for them, and the
 * TUI runs them by matching the raw typed text, so a prompt-shaped `/compact`
 * arrives at the model as literal text. Each entry here therefore needs its
 * own RPC frame, which is why the list holds only what is wired below rather
 * than everything the TUI offers.
 */
// Descriptions are getters so they translate when the palette reads them, not when this module loads.
export const BUILTIN_COMMANDS: ReadonlyArray<{ readonly name: string; readonly description: string }> = [
  {
    name: COMPACT,
    get description() {
      return t('webDashboard.commands.compactDescription', 'Manually compact the session context');
    },
  },
  {
    name: CLEAR,
    get description() {
      return t(
        'webDashboard.commands.clearDescription',
        'Start fresh: Po forgets the conversation so far, the transcript stays',
      );
    },
  },
];

/**
 * The frame a typed built-in maps to, or undefined when the text is an
 * ordinary prompt. The argument is passed through, so `/compact keep the API
 * decisions` reaches Pi as its custom instruction.
 */
export function builtinCommandFrame(text: string): Frame | undefined {
  // Split on any whitespace, not a space: the composer folds text attachments
  // into the draft with newlines, so a space-only split reads the newline as
  // part of the command name and silently sends the whole thing to the model.
  const matched = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  // A clear takes no argument: text after it is dropped rather than sent to the model.
  if (matched?.[1] === CLEAR) return clearCommand();
  if (matched?.[1] !== COMPACT) return undefined;
  const argument = (matched[2] ?? '').trim();
  return compactCommand(argument.length > 0 ? argument : undefined);
}
export function getAvailableModelsCommand(): Frame {
  return { type: 'get_available_models' };
}

export function getAvailableThinkingLevelsCommand(): Frame {
  return { type: 'get_available_thinking_levels' };
}

export function setModelCommand(provider: string, modelId: string): Frame {
  return { type: 'set_model', provider, modelId };
}

export function setThinkingLevelCommand(level: string): Frame {
  return { type: 'set_thinking_level', level };
}

export function setSessionNameCommand(name: string): Frame {
  return { type: 'set_session_name', name };
}

export function dialogValue(id: string, value: string): Frame {
  return { type: 'extension_ui_response', id, value };
}

export function dialogConfirmed(id: string, confirmed: boolean): Frame {
  return { type: 'extension_ui_response', id, confirmed };
}

export function dialogCancelled(id: string): Frame {
  return { type: 'extension_ui_response', id, cancelled: true };
}
