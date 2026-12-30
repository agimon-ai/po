import { COMPUTER_TOOL_COLLAPSED_LINES, computerExecCallSummary as execSummary } from './computerToolView';

export const computerExecToolName = 'computer_exec' as const;
export const computerExecCollapsedLines = COMPUTER_TOOL_COLLAPSED_LINES;

export function computerExecCallSummary(args: Readonly<Record<string, unknown>>): string {
  return execSummary(args);
}
