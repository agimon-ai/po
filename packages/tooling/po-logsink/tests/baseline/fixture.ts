import type { NewLog } from '../../src/models/schema';

// US spring-forward. Rows after the first minute arrive before the workflow starts.
const epoch = Date.parse('2026-03-08T07:00:00Z');
export function baselineLogs(): NewLog[] {
  const logs: NewLog[] = [];
  function add(ms: number, message: string, fields: Partial<NewLog> = {}) {
    logs.push({
      id: 'fixture-' + logs.length,
      createdAt: new Date(epoch + 3600000 + logs.length),
      timestamp: new Date(epoch + ms),
      level: 'info',
      message,
      service: 'pi',
      sessionId: 'one',
      workflowRunKey: 'late',
      ...fields,
    });
  }
  add(-45000, 'po expired');
  add(-1, 'po resources');
  for (const [i, input] of [10, 10, 100, undefined].entries()) {
    add(i < 2 ? 0 : 60000, 'model_proxy.tool_token_sample', {
      service: 'model-proxy',
      metadata: {
        'model_proxy.provider': 'alpha',
        'model_proxy.model': 'a',
        'model_proxy.tool.name': 'Read',
        'model_proxy.token_attribution': 'toolOutputImpact',
        'gen_ai.usage.input_tokens': input,
        'gen_ai.usage.output_tokens': input === undefined ? 7 : undefined,
      },
    });
  }
  for (const ms of [899999, 900000])
    add(ms, 'po.turn.finished', {
      traceId: 'trace',
      metadata: {
        'wake.evaluation_id': 'evaluation',
        'po.turn.index': 0,
        'gen_ai.usage.input_tokens': 8,
        'gen_ai.usage.output_tokens': 5,
        'gen_ai.usage.total_tokens': 13,
      },
    });
  for (const tool of ['exec', 'discover']) {
    add(900000, 'po.tool_result', { metadata: { 'tool.name': tool } });
    add(900000, 'po.tool_result', { signalType: 'span', spanId: tool, metadata: { 'tool.name': tool } });
  }
  for (const id of ['two', 'three'])
    add(60000, 'workflow.run.started', {
      service: 'workflow-mcp',
      sessionId: id,
      workflowRunKey: 'shared',
      workflowRunId: id,
      workflowName: id,
    });
  for (const key of ['late', 'shared']) {
    const late = key === 'late';
    add(late ? -1000 : 900001, 'model_proxy.llm_usage', {
      service: 'model-proxy',
      sessionId: late ? 'one' : 'other',
      workflowRunKey: key,
      metadata: {
        'model_proxy.provider': late ? 'alpha' : 'beta',
        'model_proxy.model': late ? 'a' : 'b',
        'gen_ai.usage.input_tokens': 30,
        'gen_ai.usage.output_tokens': 2,
      },
    });
  }
  add(-2000, 'workflow.run.started', { service: 'workflow-mcp', workflowRunId: 'one', workflowName: 'Development' });
  add(0, 'po resources error', { level: 'error', sessionId: 'two', workflowRunKey: 'shared' });
  return logs;
}
