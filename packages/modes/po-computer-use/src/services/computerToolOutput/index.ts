import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { trimToolText } from '@agimon-ai/po-core/toolOutput';

import { ComputerScriptExecutionError } from '../../dataTypes/computerScriptExecutionError';
import type { ComputerScriptExecutionResult } from '../../types/computerScript';
import type { ComputerUseObservation } from '../../types/computerUse';

// safety-cap: hard 256 KB ceiling on serialized computer-use JSON
const MAX_SAFETY_TEXT_BYTES = 256 * 1024;
const COMPUTER_USE_MODEL_MAX_CHARS = 32_768;
const MAX_IMAGE_DATA_LENGTH = 8 * 1024 * 1024;

function content(
  value: unknown,
  observation: ComputerUseObservation,
  options?: { trimForModel?: boolean },
): PoHeadlessToolResult['content'] {
  const rawText = JSON.stringify(value);
  if (new TextEncoder().encode(rawText).byteLength > MAX_SAFETY_TEXT_BYTES)
    throw new Error('Computer-use text response exceeds the size limit.');
  const text = options?.trimForModel
    ? trimToolText({ text: rawText, maxChars: COMPUTER_USE_MODEL_MAX_CHARS, retain: 'head-tail' }).text
    : rawText;
  const screenshot = observation.screenshot;
  if (
    screenshot &&
    ((screenshot.mimeType !== 'image/png' && screenshot.mimeType !== 'image/jpeg') ||
      screenshot.data.length > MAX_IMAGE_DATA_LENGTH)
  ) {
    throw new Error('Computer-use screenshot exceeds the image limit.');
  }
  return [
    { type: 'text', text },
    ...(screenshot
      ? [
          {
            type: 'image' as const,
            mimeType: screenshot.mimeType,
            data: screenshot.data,
          },
        ]
      : []),
  ];
}

export function computerObservationOutput(observation: ComputerUseObservation, options?: { trimForModel?: boolean }) {
  return {
    content: content({ ...observation, screenshot: undefined }, observation, options),
    details: observation,
  };
}

export function computerScriptOutput(result: ComputerScriptExecutionResult, options?: { trimForModel?: boolean }) {
  try {
    return {
      content: content(
        {
          ...result,
          observation: { ...result.observation, screenshot: undefined },
        },
        result.observation,
        options,
      ),
      details: result,
    };
  } catch (error) {
    if (result.metrics === undefined) throw error;
    // Formatting happens after the actions complete. Preserve that progress so a caller does not replay them.
    throw new ComputerScriptExecutionError({
      message: error instanceof Error ? error.message : String(error),
      completedActions: result.metrics.actions,
      outcomeUncertain: false,
    });
  }
}

export function computerScriptFailure(error: unknown) {
  const details = {
    // safety-cap: bounded failure summary string
    error: (error instanceof Error ? error.message : String(error)).slice(0, 1024),
    ...(error instanceof ComputerScriptExecutionError
      ? {
          completedActions: error.completedActions,
          outcomeUncertain: error.outcomeUncertain,
        }
      : {}),
  };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(details) }],
    details,
    isError: true,
  };
}
