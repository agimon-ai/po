import { COMPUTER_TOOL_COLLAPSED_LINES, computerActionCallParts } from './computerToolView';

export const computerActionToolName = 'computer_action' as const;
export const computerActionCollapsedLines = COMPUTER_TOOL_COLLAPSED_LINES;

export function computerActionCallSummary(args: Readonly<Record<string, unknown>>): string {
  return computerActionCallParts(args).join(' ');
}
