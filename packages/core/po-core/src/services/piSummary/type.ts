import type { generateSummary } from '@earendil-works/pi-coding-agent';

type SummaryArgs = Parameters<typeof generateSummary>;

export type Summarize = (
  messages: SummaryArgs[0],
  model: SummaryArgs[1],
  signal: SummaryArgs[5],
  input: { protocol?: string; steering?: string; userFocus?: string; previousSummary?: string; incremental?: boolean },
  thinkingLevel: SummaryArgs[8],
  complete: NonNullable<SummaryArgs[9]>,
) => Promise<string>;
