import { type ResultBudget, type ToolResult } from '../../types/bashResult';
import type { BashRunResult } from '../../types/bashRunService';
import { formatRunResult as formatBashRunResult } from '../bashResult';
import { summarizeLog } from '../logReader';
import type { RunnerHostPlatform } from '../runnerPlatform';

export function formatRunnerResult(
  result: BashRunResult,
  budget: ResultBudget = {},
  platform?: RunnerHostPlatform,
): Promise<ToolResult> {
  return formatBashRunResult(
    result,
    budget,
    platform
      ? (logPath, maxLines, maxBytes, maxTokens) =>
          summarizeLog(logPath, maxLines, maxBytes, maxTokens, undefined, platform)
      : summarizeLog,
  );
}
