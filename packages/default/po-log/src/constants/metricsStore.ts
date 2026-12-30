/**
 * The only telemetry attributes a metrics entry carries. A session forwards these and nothing else, and the
 * store reads these and nothing else, so a new attribute reaches stored metrics only by being named here.
 */
export const METRICS_ATTRIBUTE = {
  session: 'po.session.id',
  provider: 'gen_ai.provider.name',
  requestModel: 'gen_ai.request.model',
  responseModel: 'gen_ai.response.model',
  inputTokens: 'gen_ai.usage.input_tokens',
  outputTokens: 'gen_ai.usage.output_tokens',
  totalTokens: 'gen_ai.usage.total_tokens',
  cacheReadTokens: 'gen_ai.usage.cache_read_tokens',
  reasoningTokens: 'gen_ai.usage.reasoning_tokens',
  tool: 'tool.name',
  toolError: 'tool.result.error',
  tokenAttribution: 'token_attribution',
  outcome: 'outcome',
} as const;

/** Entries one `record` call accepts. A session splits a larger burst before sending it. */
export const METRICS_MAX_ENTRIES_PER_CALL = 500;

/** The one attribution the telemetry emits for tool tokens: the whole turn's total, shared by every tool in it. */
export const TOOL_CALL_TURN_ATTRIBUTION = 'toolCallTurn';
